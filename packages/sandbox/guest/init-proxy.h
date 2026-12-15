/* SPDX-License-Identifier: Apache-2.0 */
#ifndef BELLJAR_INIT_PROXY_H
#define BELLJAR_INIT_PROXY_H

/*
 * Single-process non-blocking poll() TCP-to-upstream egress multiplexer.
 * Replaces fork()-per-connection pumping in guest PID 1 while preserving
 * half-close (SHUT_WR) draining, independent directional backpressure, and
 * idle connection lifetime (infinite poll timeout). POSIX-only.
 */

#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/types.h>
#include <unistd.h>

#ifndef BELLJAR_PROXY_MAX_CONNS
#define BELLJAR_PROXY_MAX_CONNS 512
#endif
#define BELLJAR_PROXY_BUF_SIZE 16384

typedef int (*belljar_proxy_dial_fn)(void *ctx, bool *in_progress);

typedef struct {
    int client_fd;
    int upstream_fd;
    bool connecting;
    bool c_eof;
    bool u_eof;
    bool c_shut_wr;
    bool u_shut_wr;
    size_t c2u_off;
    size_t c2u_len;
    size_t u2c_off;
    size_t u2c_len;
    uint8_t *c2u;
    uint8_t *u2c;
} BelljarProxyConn;

static inline bool belljar_proxy_set_nonblock(int fd) {
    int flags = fcntl(fd, F_GETFL);
    if (flags < 0) return false;
    if (fcntl(fd, F_SETFL, flags | O_NONBLOCK) != 0) return false;
    int fd_flags = fcntl(fd, F_GETFD);
    if (fd_flags >= 0) {
        (void)fcntl(fd, F_SETFD, fd_flags | FD_CLOEXEC);
    }
    return true;
}

static inline void belljar_proxy_compact_buf(uint8_t *buf, size_t *off, size_t *len) {
    if (*len == 0) {
        *off = 0;
    } else if (*off > 0 && (*off + *len >= BELLJAR_PROXY_BUF_SIZE || *off >= BELLJAR_PROXY_BUF_SIZE / 2)) {
        memmove(buf, buf + *off, *len);
        *off = 0;
    }
}

static void belljar_proxy_close_conn(BelljarProxyConn *conn) {
    if (conn->client_fd >= 0) {
        close(conn->client_fd);
        conn->client_fd = -1;
    }
    if (conn->upstream_fd >= 0) {
        close(conn->upstream_fd);
        conn->upstream_fd = -1;
    }
    free(conn->c2u);
    conn->c2u = NULL;
    conn->u2c = NULL;
    conn->connecting = false;
    conn->c_eof = false;
    conn->u_eof = false;
    conn->c_shut_wr = false;
    conn->u_shut_wr = false;
    conn->c2u_off = 0;
    conn->c2u_len = 0;
    conn->u2c_off = 0;
    conn->u2c_len = 0;
}

static bool belljar_proxy_flush(
    int dst_fd,
    uint8_t *buf,
    size_t *off,
    size_t *len,
    bool src_eof,
    bool *dst_shut_wr
) {
    while (*len > 0) {
        ssize_t n = write(dst_fd, buf + *off, *len);
        if (n > 0) {
            *off += (size_t)n;
            *len -= (size_t)n;
            if (*len == 0) *off = 0;
            continue;
        }
        if (n < 0) {
            if (errno == EINTR) continue;
            if (errno == EAGAIN || errno == EWOULDBLOCK) break;
            return false;
        }
        return false;
    }
    if (*len == 0 && src_eof && !*dst_shut_wr) {
        (void)shutdown(dst_fd, SHUT_WR);
        *dst_shut_wr = true;
    }
    return true;
}

static bool belljar_proxy_read(
    int src_fd,
    uint8_t *buf,
    size_t *off,
    size_t *len,
    bool *src_eof
) {
    belljar_proxy_compact_buf(buf, off, len);
    size_t space = BELLJAR_PROXY_BUF_SIZE - (*off + *len);
    if (space == 0) return true;
    ssize_t n = read(src_fd, buf + *off + *len, space);
    if (n > 0) {
        *len += (size_t)n;
        return true;
    }
    if (n == 0) {
        *src_eof = true;
        return true;
    }
    if (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK) {
        return true;
    }
    return false;
}

static void belljar_proxy_step_conn(BelljarProxyConn *conn, short c_revents, short u_revents) {
    if ((c_revents & POLLNVAL) || (u_revents & POLLNVAL)) {
        belljar_proxy_close_conn(conn);
        return;
    }
    if (conn->connecting) {
        if (u_revents & (POLLOUT | POLLERR | POLLHUP)) {
            int so_err = 0;
            socklen_t so_len = (socklen_t)sizeof(so_err);
            if (getsockopt(conn->upstream_fd, SOL_SOCKET, SO_ERROR, &so_err, &so_len) != 0 || so_err != 0) {
                belljar_proxy_close_conn(conn);
                return;
            }
            conn->connecting = false;
        }
        return;
    }

    if ((c_revents & (POLLOUT | POLLERR | POLLHUP)) && conn->u2c_len > 0) {
        if (!belljar_proxy_flush(
                conn->client_fd, conn->u2c, &conn->u2c_off, &conn->u2c_len, conn->u_eof, &conn->c_shut_wr)) {
            belljar_proxy_close_conn(conn);
            return;
        }
    }
    if ((u_revents & (POLLOUT | POLLERR | POLLHUP)) && conn->c2u_len > 0) {
        if (!belljar_proxy_flush(
                conn->upstream_fd, conn->c2u, &conn->c2u_off, &conn->c2u_len, conn->c_eof, &conn->u_shut_wr)) {
            belljar_proxy_close_conn(conn);
            return;
        }
    }

    if ((c_revents & (POLLIN | POLLHUP | POLLERR)) && !conn->c_eof) {
        if (!belljar_proxy_read(conn->client_fd, conn->c2u, &conn->c2u_off, &conn->c2u_len, &conn->c_eof)) {
            belljar_proxy_close_conn(conn);
            return;
        }
        if (conn->c2u_len > 0 || (conn->c_eof && !conn->u_shut_wr)) {
            if (!belljar_proxy_flush(
                    conn->upstream_fd, conn->c2u, &conn->c2u_off, &conn->c2u_len, conn->c_eof, &conn->u_shut_wr)) {
                belljar_proxy_close_conn(conn);
                return;
            }
        }
    }

    if ((u_revents & (POLLIN | POLLHUP | POLLERR)) && !conn->u_eof) {
        if (!belljar_proxy_read(conn->upstream_fd, conn->u2c, &conn->u2c_off, &conn->u2c_len, &conn->u_eof)) {
            belljar_proxy_close_conn(conn);
            return;
        }
        if (conn->u2c_len > 0 || (conn->u_eof && !conn->c_shut_wr)) {
            if (!belljar_proxy_flush(
                    conn->client_fd, conn->u2c, &conn->u2c_off, &conn->u2c_len, conn->u_eof, &conn->c_shut_wr)) {
                belljar_proxy_close_conn(conn);
                return;
            }
        }
    }

    if (conn->c_shut_wr && conn->u_shut_wr) {
        belljar_proxy_close_conn(conn);
    }
}

static bool belljar_proxy_accept_ready(
    int listen_fd,
    belljar_proxy_dial_fn dial_fn,
    void *dial_ctx,
    BelljarProxyConn *conns,
    bool *in_use,
    size_t *active,
    size_t *active_count,
    bool *pause_accept
) {
    while (*active_count < BELLJAR_PROXY_MAX_CONNS) {
        int cfd = accept(listen_fd, NULL, NULL);
        if (cfd < 0) {
            if (errno == EINTR || errno == ECONNABORTED) continue;
            if (errno == EAGAIN || errno == EWOULDBLOCK) return true;
            if (errno == EMFILE || errno == ENFILE) {
                *pause_accept = true;
                return true;
            }
            return false;
        }
        if (!belljar_proxy_set_nonblock(cfd)) {
            close(cfd);
            continue;
        }
        bool in_progress = false;
        int ufd = dial_fn(dial_ctx, &in_progress);
        if (ufd < 0) {
            close(cfd);
            continue;
        }
        if (!belljar_proxy_set_nonblock(ufd)) {
            close(ufd);
            close(cfd);
            continue;
        }
        size_t slot = BELLJAR_PROXY_MAX_CONNS;
        for (size_t i = 0; i < BELLJAR_PROXY_MAX_CONNS; i++) {
            if (!in_use[i]) {
                slot = i;
                break;
            }
        }
        if (slot == BELLJAR_PROXY_MAX_CONNS) {
            close(ufd);
            close(cfd);
            return true;
        }
        BelljarProxyConn *conn = &conns[slot];
        uint8_t *bufs = (uint8_t *)malloc(BELLJAR_PROXY_BUF_SIZE * 2);
        if (!bufs) {
            close(ufd);
            close(cfd);
            return true;
        }
        conn->c2u = bufs;
        conn->u2c = bufs + BELLJAR_PROXY_BUF_SIZE;
        conn->client_fd = cfd;
        conn->upstream_fd = ufd;
        conn->connecting = in_progress;
        conn->c_eof = false;
        conn->u_eof = false;
        conn->c_shut_wr = false;
        conn->u_shut_wr = false;
        conn->c2u_off = 0;
        conn->c2u_len = 0;
        conn->u2c_off = 0;
        conn->u2c_len = 0;
        in_use[slot] = true;
        active[(*active_count)++] = slot;
    }
    return true;
}

static void belljar_run_egress_proxy_loop(
    int listen_fd,
    belljar_proxy_dial_fn dial_fn,
    void *dial_ctx
) {
    if (listen_fd < 0 || !dial_fn) return;
    signal(SIGPIPE, SIG_IGN);
    if (!belljar_proxy_set_nonblock(listen_fd)) return;

    BelljarProxyConn *conns = (BelljarProxyConn *)calloc(BELLJAR_PROXY_MAX_CONNS, sizeof(*conns));
    if (!conns) return;
    for (size_t i = 0; i < BELLJAR_PROXY_MAX_CONNS; i++) {
        conns[i].client_fd = -1;
        conns[i].upstream_fd = -1;
    }

    bool in_use[BELLJAR_PROXY_MAX_CONNS];
    memset(in_use, 0, sizeof(in_use));
    size_t active[BELLJAR_PROXY_MAX_CONNS];
    size_t active_count = 0;
    bool pause_accept = false;

    struct pollfd pfds[1 + 2 * BELLJAR_PROXY_MAX_CONNS];
    int c_pfd[BELLJAR_PROXY_MAX_CONNS];
    int u_pfd[BELLJAR_PROXY_MAX_CONNS];

    for (;;) {
        nfds_t nfds = 0;
        int listen_pfd = -1;
        if (active_count < BELLJAR_PROXY_MAX_CONNS && (!pause_accept || active_count == 0)) {
            listen_pfd = (int)nfds;
            pfds[nfds].fd = listen_fd;
            pfds[nfds].events = POLLIN;
            pfds[nfds].revents = 0;
            nfds++;
        }
        pause_accept = false;

        for (size_t i = 0; i < active_count; i++) {
            BelljarProxyConn *conn = &conns[active[i]];
            c_pfd[i] = -1;
            u_pfd[i] = -1;
            if (conn->connecting) {
                u_pfd[i] = (int)nfds;
                pfds[nfds].fd = conn->upstream_fd;
                pfds[nfds].events = POLLOUT;
                pfds[nfds].revents = 0;
                nfds++;
                continue;
            }
            belljar_proxy_compact_buf(conn->c2u, &conn->c2u_off, &conn->c2u_len);
            belljar_proxy_compact_buf(conn->u2c, &conn->u2c_off, &conn->u2c_len);

            short c_events = 0;
            if (!conn->c_eof && conn->c2u_off + conn->c2u_len < BELLJAR_PROXY_BUF_SIZE) {
                c_events |= POLLIN;
            }
            if (conn->u2c_len > 0 && !conn->c_shut_wr) {
                c_events |= POLLOUT;
            }
            if (c_events != 0) {
                c_pfd[i] = (int)nfds;
                pfds[nfds].fd = conn->client_fd;
                pfds[nfds].events = c_events;
                pfds[nfds].revents = 0;
                nfds++;
            }

            short u_events = 0;
            if (!conn->u_eof && conn->u2c_off + conn->u2c_len < BELLJAR_PROXY_BUF_SIZE) {
                u_events |= POLLIN;
            }
            if (conn->c2u_len > 0 && !conn->u_shut_wr) {
                u_events |= POLLOUT;
            }
            if (u_events != 0) {
                u_pfd[i] = (int)nfds;
                pfds[nfds].fd = conn->upstream_fd;
                pfds[nfds].events = u_events;
                pfds[nfds].revents = 0;
                nfds++;
            }
        }

        int rc = poll(pfds, nfds, -1);
        if (rc < 0) {
            if (errno == EINTR) continue;
            break;
        }

        size_t prev_active = active_count;
        for (size_t i = 0; i < prev_active; i++) {
            short c_rev = c_pfd[i] >= 0 ? pfds[c_pfd[i]].revents : 0;
            short u_rev = u_pfd[i] >= 0 ? pfds[u_pfd[i]].revents : 0;
            if (c_rev == 0 && u_rev == 0) continue;
            belljar_proxy_step_conn(&conns[active[i]], c_rev, u_rev);
        }

        size_t kept = 0;
        for (size_t i = 0; i < active_count; i++) {
            size_t slot = active[i];
            if (conns[slot].client_fd < 0) {
                in_use[slot] = false;
            } else {
                active[kept++] = slot;
            }
        }
        active_count = kept;

        if (listen_pfd >= 0) {
            short l_rev = pfds[listen_pfd].revents;
            if (l_rev & (POLLNVAL | POLLERR)) break;
            if (l_rev & POLLIN) {
                if (!belljar_proxy_accept_ready(
                        listen_fd, dial_fn, dial_ctx, conns, in_use, active, &active_count, &pause_accept)) {
                    break;
                }
            }
        }
    }

    for (size_t i = 0; i < active_count; i++) {
        belljar_proxy_close_conn(&conns[active[i]]);
    }
    free(conns);
}

#endif /* BELLJAR_INIT_PROXY_H */
