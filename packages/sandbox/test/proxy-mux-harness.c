/* SPDX-License-Identifier: Apache-2.0 */
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define BELLJAR_PROXY_MAX_CONNS 128
#include "init-proxy.h"

#ifndef MAP_ANON
#define MAP_ANON MAP_ANONYMOUS
#endif

typedef struct {
    volatile pid_t proxy_pid;
    volatile int dial_count;
    volatile int in_progress_dials;
    volatile int fork_mismatch;
    volatile int last_open_fds;
} ProxyStats;

typedef struct {
    uint16_t upstream_port;
    ProxyStats *stats;
} HarnessDialCtx;

typedef struct {
    int fd;
    size_t tx_off, rx_off;
    bool shut_wr, done;
    uint8_t *tx, *rx;
} ClientStream;

typedef struct {
    int fd;
    size_t off, len;
    bool eof, done;
    uint8_t buf[16384];
} EchoConn;

static pid_t g_proxy_pid = -1;

static void cleanup_proxy(void) {
    if (g_proxy_pid > 0) {
        kill(g_proxy_pid, SIGTERM);
        (void)waitpid(g_proxy_pid, NULL, 0);
        g_proxy_pid = -1;
    }
}

static void fail(const char *msg) {
    fprintf(stderr, "FAIL: %s (errno=%d: %s)\n", msg, errno, strerror(errno));
    cleanup_proxy();
    _exit(1);
}

static void fill_pattern(uint8_t *buf, size_t len, uint32_t seed) {
    for (size_t i = 0; i < len; i++) buf[i] = (uint8_t)((seed * 37u + (uint32_t)i * 13u + (uint32_t)(i >> 8)) & 0xffu);
}

static void sleep_ms(int ms) {
    struct timespec ts = { .tv_sec = ms / 1000, .tv_nsec = (long)(ms % 1000) * 1000000L };
    while (nanosleep(&ts, &ts) != 0 && errno == EINTR) {}
}

static void raise_nofile_limit(void) {
    struct rlimit rl;
    if (getrlimit(RLIMIT_NOFILE, &rl) != 0 || rl.rlim_cur >= 2048) return;
    rl.rlim_cur = (rl.rlim_max != RLIM_INFINITY && rl.rlim_max < 2048) ? rl.rlim_max : 2048;
    (void)setrlimit(RLIMIT_NOFILE, &rl);
}

static int count_open_fds(void) {
    int count = 0;
    for (int fd = 0; fd < 512; fd++) if (fcntl(fd, F_GETFD) >= 0) count++;
    return count;
}

static int make_loopback_listener(uint16_t *out_port) {
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) fail("socket listener");
    int opt = 1;
    (void)setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &opt, sizeof(opt));
    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    if (bind(fd, (const struct sockaddr *)&addr, sizeof(addr)) != 0 || listen(fd, 128) != 0) fail("bind/listen");
    socklen_t alen = (socklen_t)sizeof(addr);
    if (getsockname(fd, (struct sockaddr *)&addr, &alen) != 0) fail("getsockname");
    *out_port = ntohs(addr.sin_port);
    return fd;
}

static int connect_loopback(uint16_t port, bool nonblock, int rcvbuf) {
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) fail("socket client");
    if (rcvbuf > 0) (void)setsockopt(fd, SOL_SOCKET, SO_RCVBUF, &rcvbuf, sizeof(rcvbuf));
    if (nonblock && !belljar_proxy_set_nonblock(fd)) fail("set_nonblock client");
    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    addr.sin_port = htons(port);
    if (connect(fd, (const struct sockaddr *)&addr, sizeof(addr)) != 0 && (!nonblock || errno != EINPROGRESS)) {
        fail("connect_loopback");
    }
    return fd;
}

static int accept_blocking(int srv) {
    for (;;) {
        struct pollfd pfd = { .fd = srv, .events = POLLIN, .revents = 0 };
        int rc = poll(&pfd, 1, 5000);
        if (rc < 0 && errno == EINTR) continue;
        if (rc <= 0) fail("accept_blocking timeout");
        int fd = accept(srv, NULL, NULL);
        if (fd >= 0) {
            int flags = fcntl(fd, F_GETFL);
            if (flags >= 0 && (flags & O_NONBLOCK)) (void)fcntl(fd, F_SETFL, flags & ~O_NONBLOCK);
            return fd;
        }
        if (errno != EINTR && errno != EAGAIN && errno != EWOULDBLOCK) fail("accept_blocking");
    }
}

static void io_exact(int fd, uint8_t *buf, size_t len, bool is_write) {
    size_t off = 0;
    while (off < len) {
        ssize_t n = is_write ? write(fd, buf + off, len - off) : read(fd, buf + off, len - off);
        if (n > 0) off += (size_t)n;
        else if (n < 0 && errno == EINTR) continue;
        else fail(is_write ? "write_exact" : "read_exact");
    }
}

static int harness_dial_upstream(void *ctx, bool *in_progress) {
    HarnessDialCtx *d = (HarnessDialCtx *)ctx;
    if (in_progress) *in_progress = false;
    if (d->stats->proxy_pid != getpid()) d->stats->fork_mismatch = 1;
    d->stats->last_open_fds = count_open_fds();
    d->stats->dial_count += 1;

    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0 || !belljar_proxy_set_nonblock(fd)) {
        if (fd >= 0) close(fd);
        return -1;
    }
    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    addr.sin_port = htons(d->upstream_port);
    if (connect(fd, (const struct sockaddr *)&addr, sizeof(addr)) != 0) {
        if (errno == EINPROGRESS) {
            if (in_progress) *in_progress = true;
            d->stats->in_progress_dials += 1;
            return fd;
        }
        close(fd);
        return -1;
    }
    return fd;
}

static void step_echo_client(ClientStream *c, short rev, size_t payload_len, int *clients_done) {
    if (rev & POLLOUT) {
        ssize_t n = write(c->fd, c->tx + c->tx_off, payload_len - c->tx_off);
        if (n > 0) {
            c->tx_off += (size_t)n;
            if (c->tx_off == payload_len) {
                (void)shutdown(c->fd, SHUT_WR);
                c->shut_wr = true;
            }
        } else if (n < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) {
            fail("batch client write");
        }
    }
    if (rev & (POLLIN | POLLHUP | POLLERR)) {
        uint8_t extra[64];
        uint8_t *dst = c->rx_off < payload_len ? c->rx + c->rx_off : extra;
        size_t cap = c->rx_off < payload_len ? payload_len - c->rx_off : sizeof(extra);
        ssize_t n = read(c->fd, dst, cap);
        if (n > 0) {
            if (c->rx_off + (size_t)n > payload_len) fail("batch client extra bytes");
            c->rx_off += (size_t)n;
        } else if (n == 0) {
            if (c->rx_off != payload_len || memcmp(c->tx, c->rx, payload_len) != 0) fail("batch mismatch");
            close(c->fd);
            c->fd = -1;
            c->done = true;
            (*clients_done)++;
        } else if (errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) {
            fail("batch client read");
        }
    }
}

static void step_echo_server(EchoConn *s, short rev, bool allow_write, int *servers_done) {
    if ((rev & (POLLIN | POLLHUP | POLLERR)) && !s->eof) {
        if (s->len == 0) s->off = 0;
        size_t space = sizeof(s->buf) - (s->off + s->len);
        if (space > 0) {
            ssize_t n = read(s->fd, s->buf + s->off + s->len, space);
            if (n > 0) s->len += (size_t)n;
            else if (n == 0) s->eof = true;
            else if (errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) fail("batch server read");
        }
    }
    if (allow_write && s->len > 0) {
        ssize_t n = write(s->fd, s->buf + s->off, s->len);
        if (n > 0) {
            s->off += (size_t)n;
            s->len -= (size_t)n;
            if (s->len == 0) s->off = 0;
        } else if (n < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) {
            fail("batch server write");
        }
    }
    if (s->eof && s->len == 0) {
        close(s->fd);
        s->fd = -1;
        s->done = true;
        (*servers_done)++;
    }
}

static void run_concurrent_echo_batch(
    int upstream_srv, uint16_t proxy_port, int count, size_t payload_len, uint32_t seed_base, int hold_before_rest
) {
    ClientStream *clients = (ClientStream *)calloc((size_t)count, sizeof(*clients));
    EchoConn *servers = (EchoConn *)calloc((size_t)count, sizeof(*servers));
    struct pollfd *pfds = (struct pollfd *)calloc((size_t)(1 + count * 2), sizeof(*pfds));
    int *c_idx = (int *)malloc((size_t)count * sizeof(int));
    int *s_idx = (int *)malloc((size_t)count * sizeof(int));
    if (!clients || !servers || !pfds || !c_idx || !s_idx) fail("oom batch");

    int first_wave = (hold_before_rest > 0 && hold_before_rest < count) ? hold_before_rest : count;
    for (int i = 0; i < count; i++) {
        clients[i].fd = -1;
        servers[i].fd = -1;
        clients[i].tx = (uint8_t *)malloc(payload_len);
        clients[i].rx = (uint8_t *)malloc(payload_len);
        if (!clients[i].tx || !clients[i].rx) fail("oom payload");
        fill_pattern(clients[i].tx, payload_len, seed_base + (uint32_t)i);
        if (i < first_wave) clients[i].fd = connect_loopback(proxy_port, true, 0);
    }

    int accepted = 0, clients_done = 0, servers_done = 0;
    bool launched_rest = (first_wave == count);
    while (clients_done < count || servers_done < count) {
        if (!launched_rest && accepted >= first_wave) {
            for (int i = first_wave; i < count; i++) clients[i].fd = connect_loopback(proxy_port, true, 0);
            launched_rest = true;
        }
        nfds_t nfds = 0;
        int srv_pfd = -1;
        if (accepted < count) {
            srv_pfd = (int)nfds;
            pfds[nfds++] = (struct pollfd){ .fd = upstream_srv, .events = POLLIN, .revents = 0 };
        }
        for (int i = 0; i < count; i++) {
            c_idx[i] = -1;
            if (clients[i].fd >= 0 && !clients[i].done) {
                short ev = POLLIN | ((launched_rest && !clients[i].shut_wr) ? POLLOUT : 0);
                c_idx[i] = (int)nfds;
                pfds[nfds++] = (struct pollfd){ .fd = clients[i].fd, .events = ev, .revents = 0 };
            }
            s_idx[i] = -1;
            if (servers[i].fd >= 0 && !servers[i].done) {
                short ev = (!servers[i].eof && servers[i].off + servers[i].len < sizeof(servers[i].buf) ? POLLIN : 0) |
                           (launched_rest && servers[i].len > 0 ? POLLOUT : 0);
                if (ev != 0) {
                    s_idx[i] = (int)nfds;
                    pfds[nfds++] = (struct pollfd){ .fd = servers[i].fd, .events = ev, .revents = 0 };
                }
            }
        }
        int rc = poll(pfds, nfds, 10000);
        if (rc < 0 && errno == EINTR) continue;
        if (rc <= 0) fail("batch poll");

        if (srv_pfd >= 0 && (pfds[srv_pfd].revents & POLLIN)) {
            while (accepted < count) {
                int sfd = accept(upstream_srv, NULL, NULL);
                if (sfd < 0) {
                    if (errno == EINTR) continue;
                    if (errno == EAGAIN || errno == EWOULDBLOCK) break;
                    fail("batch accept");
                }
                if (!belljar_proxy_set_nonblock(sfd)) fail("batch set_nonblock");
                servers[accepted++].fd = sfd;
            }
        }
        for (int i = 0; i < count; i++) {
            if (c_idx[i] >= 0) step_echo_client(&clients[i], pfds[c_idx[i]].revents, payload_len, &clients_done);
            if (s_idx[i] >= 0) step_echo_server(&servers[i], pfds[s_idx[i]].revents, launched_rest, &servers_done);
        }
    }
    for (int i = 0; i < count; i++) { free(clients[i].tx); free(clients[i].rx); }
    free(clients); free(servers); free(pfds); free(c_idx); free(s_idx);
}

static void pump_pair(
    int wr_fd, const uint8_t *tx, size_t *tx_off, size_t tx_len,
    int rd_fd, uint8_t *rx, size_t rx_len, bool close_writer, int timeout_ms, const char *label
) {
    size_t rx_off = 0;
    bool w_done = (*tx_off >= tx_len);
    while (rx_off < rx_len || (close_writer && !w_done)) {
        struct pollfd pfds[2] = {
            { .fd = rd_fd, .events = POLLIN, .revents = 0 },
            { .fd = w_done ? -1 : wr_fd, .events = POLLOUT, .revents = 0 },
        };
        int rc = poll(pfds, w_done ? 1 : 2, timeout_ms);
        if (rc < 0 && errno == EINTR) continue;
        if (rc <= 0) fail(label);
        if (!w_done && (pfds[1].revents & POLLOUT)) {
            ssize_t n = write(wr_fd, tx + *tx_off, tx_len - *tx_off);
            if (n > 0) {
                *tx_off += (size_t)n;
                if (*tx_off == tx_len) {
                    if (close_writer) close(wr_fd);
                    w_done = true;
                }
            } else if (n < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) {
                fail(label);
            }
        }
        if (pfds[0].revents & (POLLIN | POLLHUP | POLLERR)) {
            ssize_t n = read(rd_fd, rx + rx_off, rx_len - rx_off);
            if (n > 0) rx_off += (size_t)n;
            else if (n == 0) {
                if (rx_off != rx_len) fail(label);
                break;
            } else if (errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) {
                fail(label);
            }
        }
    }
    if (rx_off != rx_len) fail(label);
}

static void pump_half_close_tail(int writer_fd, int reader_fd, size_t len, uint32_t seed) {
    uint8_t *tx = (uint8_t *)malloc(len), *rx = (uint8_t *)malloc(len);
    if (!tx || !rx) fail("oom half_close_tail");
    fill_pattern(tx, len, seed);
    if (!belljar_proxy_set_nonblock(writer_fd) || !belljar_proxy_set_nonblock(reader_fd)) fail("hc nonblock");
    size_t tx_off = 0;
    pump_pair(writer_fd, tx, &tx_off, len, reader_fd, rx, len, true, 5000, "half-close drain");
    if (memcmp(tx, rx, len) != 0) fail("half-close payload mismatch");
    close(reader_fd);
    free(tx);
    free(rx);
}

static void test_half_close_drain(int upstream_srv, uint16_t proxy_port) {
    uint8_t msg[4096], got[4096], eof_probe = 0;

    fill_pattern(msg, sizeof(msg), 101u);
    int cfd = connect_loopback(proxy_port, false, 0), ufd = accept_blocking(upstream_srv);
    io_exact(cfd, msg, sizeof(msg), true);
    if (shutdown(cfd, SHUT_WR) != 0) fail("client SHUT_WR");
    io_exact(ufd, got, sizeof(got), false);
    if (read(ufd, &eof_probe, 1) != 0 || memcmp(msg, got, sizeof(msg)) != 0) fail("client SHUT_WR EOF");
    sleep_ms(60);
    pump_half_close_tail(ufd, cfd, 65536, 202u);

    fill_pattern(msg, sizeof(msg), 303u);
    cfd = connect_loopback(proxy_port, false, 0);
    ufd = accept_blocking(upstream_srv);
    io_exact(ufd, msg, sizeof(msg), true);
    if (shutdown(ufd, SHUT_WR) != 0) fail("upstream SHUT_WR");
    io_exact(cfd, got, sizeof(got), false);
    if (read(cfd, &eof_probe, 1) != 0 || memcmp(msg, got, sizeof(msg)) != 0) fail("upstream SHUT_WR EOF");
    sleep_ms(50);
    pump_half_close_tail(cfd, ufd, 32768, 404u);
}

static void test_slow_reader_backpressure(int upstream_srv, uint16_t proxy_port) {
    /* Linux loopback auto-tunes socket buffers past 1 MiB; 8 MiB reliably triggers EAGAIN everywhere. */
    const size_t slow_len = 8 * 1024 * 1024, rev_len = 4096;
    uint8_t *slow_tx = (uint8_t *)malloc(slow_len), *slow_rx = (uint8_t *)malloc(slow_len);
    uint8_t rev_tx[4096], rev_rx[4096];
    if (!slow_tx || !slow_rx) fail("oom slow test");
    fill_pattern(slow_tx, slow_len, 505u);
    fill_pattern(rev_tx, rev_len, 606u);

    int slow_c = connect_loopback(proxy_port, true, 8192);
    int slow_u = accept_blocking(upstream_srv);
    int small_snd = 8192;
    (void)setsockopt(slow_u, SOL_SOCKET, SO_SNDBUF, &small_snd, sizeof(small_snd));
    if (!belljar_proxy_set_nonblock(slow_u)) fail("slow_u nonblock");

    size_t slow_tx_off = 0;
    for (int rounds = 0; rounds < 4000 && slow_tx_off < slow_len; rounds++) {
        ssize_t n = write(slow_u, slow_tx + slow_tx_off, slow_len - slow_tx_off);
        if (n > 0) slow_tx_off += (size_t)n;
        else if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
            sleep_ms(10);
            ssize_t retry = write(slow_u, slow_tx + slow_tx_off, slow_len - slow_tx_off);
            if (retry > 0) slow_tx_off += (size_t)retry;
            else if (retry < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) break;
        } else if (n < 0 && errno != EINTR) fail("slow_u fill write");
    }
    if (slow_tx_off == 0 || slow_tx_off >= slow_len) fail("expected slow-reader backpressure");

    size_t rev_tx_off = 0;
    pump_pair(slow_c, rev_tx, &rev_tx_off, rev_len, slow_u, rev_rx, rev_len, false, 3000, "reverse blocked");
    if (memcmp(rev_tx, rev_rx, rev_len) != 0) fail("reverse traffic mismatch");

    run_concurrent_echo_batch(upstream_srv, proxy_port, 1, 32768, 808u, 0);

    pump_pair(slow_u, slow_tx, &slow_tx_off, slow_len, slow_c, slow_rx, slow_len, false, 15000, "slow drain");
    if (memcmp(slow_tx, slow_rx, slow_len) != 0) fail("slow_c mismatch");
    close(slow_c);
    close(slow_u);
    free(slow_tx);
    free(slow_rx);
}

int main(void) {
    signal(SIGPIPE, SIG_IGN);
    alarm(30);
    raise_nofile_limit();

    ProxyStats *stats = (ProxyStats *)mmap(NULL, sizeof(*stats), PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANON, -1, 0);
    if (stats == MAP_FAILED) fail("mmap stats");
    memset((void *)stats, 0, sizeof(*stats));

    uint16_t upstream_port = 0, proxy_port = 0;
    int upstream_srv = make_loopback_listener(&upstream_port);
    int proxy_srv = make_loopback_listener(&proxy_port);

    pid_t pid = fork();
    if (pid < 0) fail("fork proxy");
    if (pid == 0) {
        close(upstream_srv);
        stats->proxy_pid = getpid();
        HarnessDialCtx dctx = { .upstream_port = upstream_port, .stats = stats };
        belljar_run_egress_proxy_loop(proxy_srv, harness_dial_upstream, &dctx);
        close(proxy_srv);
        _exit(0);
    }
    g_proxy_pid = pid;
    close(proxy_srv);
    if (!belljar_proxy_set_nonblock(upstream_srv)) fail("upstream_srv nonblock");

    run_concurrent_echo_batch(upstream_srv, proxy_port, 32, 131072, 1u, 0);
    test_half_close_drain(upstream_srv, proxy_port);
    test_slow_reader_backpressure(upstream_srv, proxy_port);

    sleep_ms(40);
    run_concurrent_echo_batch(upstream_srv, proxy_port, 1, 256, 900u, 0);
    int baseline_fds = stats->last_open_fds;

    run_concurrent_echo_batch(upstream_srv, proxy_port, 144, 2048, 1000u, BELLJAR_PROXY_MAX_CONNS);
    run_concurrent_echo_batch(upstream_srv, proxy_port, 76, 2048, 2000u, 0);

    sleep_ms(60);
    run_concurrent_echo_batch(upstream_srv, proxy_port, 1, 256, 3000u, 0);
    int final_fds = stats->last_open_fds;

    if (stats->fork_mismatch != 0) fail("proxy forked child unexpectedly");
    if (stats->dial_count < 250) fail("unexpectedly low dial count");
    if (final_fds > baseline_fds) {
        fprintf(stderr, "FAIL: FD leak detected (baseline=%d final=%d)\n", baseline_fds, final_fds);
        cleanup_proxy();
        return 1;
    }

    printf(
        "{\"ok\":true,\"proxyPid\":%d,\"dials\":%d,\"inProgressDials\":%d,\"baselineFds\":%d,\"finalFds\":%d}\n",
        (int)stats->proxy_pid, stats->dial_count, stats->in_progress_dials, baseline_fds, final_fds
    );
    close(upstream_srv); cleanup_proxy(); munmap((void *)stats, sizeof(*stats));
    return 0;
}
