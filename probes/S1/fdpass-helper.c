// SPDX-License-Identifier: Apache-2.0
// Tiny POSIX C helper for S1: SCM_RIGHTS fd passing, MSG_PEEK, and Unix domain socket helpers.
// Build:
//   macOS: cc -shared -fPIC -O2 -o libfdpass.dylib fdpass-helper.c
//   Linux: cc -shared -fPIC -O2 -o libfdpass.so fdpass-helper.c

#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdint.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/types.h>
#include <sys/un.h>
#include <unistd.h>

static int set_cloexec(int fd) {
    int flags = fcntl(fd, F_GETFD, 0);
    if (flags < 0) return -1;
    return fcntl(fd, F_SETFD, flags | FD_CLOEXEC);
}

int fdpass_set_nonblock(int fd, int nb) {
    int flags = fcntl(fd, F_GETFL, 0);
    if (flags < 0) return -errno;
    if (nb) flags |= O_NONBLOCK;
    else flags &= ~O_NONBLOCK;
    if (fcntl(fd, F_SETFL, flags) < 0) return -errno;
    return 0;
}

int fdpass_dup(int fd) {
#ifdef F_DUPFD_CLOEXEC
    int nfd = fcntl(fd, F_DUPFD_CLOEXEC, 3);
    if (nfd < 0) return -errno;
    return nfd;
#else
    int nfd = dup(fd);
    if (nfd < 0) return -errno;
    set_cloexec(nfd);
    return nfd;
#endif
}

int fdpass_close(int fd) {
    if (fd < 0) return 0;
    return close(fd) < 0 ? -errno : 0;
}

int fdpass_listen_unix(const char *path) {
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) return -errno;
    set_cloexec(fd);
    unlink(path);
    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    size_t len = strlen(path);
    if (len >= sizeof(addr.sun_path)) {
        close(fd);
        return -ENAMETOOLONG;
    }
    memcpy(addr.sun_path, path, len + 1);
    if (bind(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
        int e = errno;
        close(fd);
        return -e;
    }
    if (listen(fd, 128) < 0) {
        int e = errno;
        close(fd);
        return -e;
    }
    return fd;
}

int fdpass_connect_unix(const char *path) {
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) return -errno;
    set_cloexec(fd);
    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    size_t len = strlen(path);
    if (len >= sizeof(addr.sun_path)) {
        close(fd);
        return -ENAMETOOLONG;
    }
    memcpy(addr.sun_path, path, len + 1);
    while (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
        if (errno == EINTR) continue;
        int e = errno;
        close(fd);
        return -e;
    }
    return fd;
}

int fdpass_accept_unix(int listen_fd, int timeout_ms) {
    if (timeout_ms >= 0) {
        struct pollfd pfd = { .fd = listen_fd, .events = POLLIN, .revents = 0 };
        int pr;
        do {
            pr = poll(&pfd, 1, timeout_ms);
        } while (pr < 0 && errno == EINTR);
        if (pr == 0) return -EAGAIN;
        if (pr < 0) return -errno;
    }
    int cfd;
    do {
        cfd = accept(listen_fd, NULL, NULL);
    } while (cfd < 0 && errno == EINTR);
    if (cfd < 0) return -errno;
    set_cloexec(cfd);
    return cfd;
}

int fdpass_poll_many(const int *fds, int nfds, int timeout_ms, int *ready_out) {
    if (nfds <= 0 || nfds > 256) return -EINVAL;
    struct pollfd pfds[256];
    for (int i = 0; i < nfds; i++) {
        pfds[i].fd = fds[i];
        pfds[i].events = POLLIN;
        pfds[i].revents = 0;
    }
    int pr;
    do {
        pr = poll(pfds, (nfds_t)nfds, timeout_ms);
    } while (pr < 0 && errno == EINTR);
    if (pr <= 0) return pr < 0 ? -errno : 0;
    int count = 0;
    for (int i = 0; i < nfds; i++) {
        if (pfds[i].revents & (POLLIN | POLLHUP | POLLERR)) {
            ready_out[count++] = i;
        }
    }
    return count;
}

int fdpass_send(int sock_fd, const uint8_t *payload, int payload_len, const int *fds, int nfds) {
    if (nfds < 0 || nfds > 64) return -EINVAL;
    uint8_t dummy = 0;
    struct iovec iov;
    if (payload && payload_len > 0) {
        iov.iov_base = (void *)payload;
        iov.iov_len = (size_t)payload_len;
    } else {
        iov.iov_base = &dummy;
        iov.iov_len = 1;
    }

    union {
        struct cmsghdr align;
        uint8_t buf[CMSG_SPACE(sizeof(int) * 64)];
    } cmsg_u;

    struct msghdr msg;
    memset(&msg, 0, sizeof(msg));
    msg.msg_iov = &iov;
    msg.msg_iovlen = 1;

    if (nfds > 0) {
        memset(&cmsg_u, 0, sizeof(cmsg_u));
        msg.msg_control = cmsg_u.buf;
        msg.msg_controllen = (socklen_t)CMSG_SPACE(sizeof(int) * (size_t)nfds);
        struct cmsghdr *cmsg = CMSG_FIRSTHDR(&msg);
        cmsg->cmsg_level = SOL_SOCKET;
        cmsg->cmsg_type = SCM_RIGHTS;
        cmsg->cmsg_len = (socklen_t)CMSG_LEN(sizeof(int) * (size_t)nfds);
        memcpy(CMSG_DATA(cmsg), fds, sizeof(int) * (size_t)nfds);
    }

    ssize_t n;
    for (;;) {
        n = sendmsg(sock_fd, &msg, 0);
        if (n >= 0) return (int)n;
        if (errno == EINTR) continue;
        if (errno == EAGAIN || errno == EWOULDBLOCK) {
            struct pollfd pfd = { .fd = sock_fd, .events = POLLOUT, .revents = 0 };
            poll(&pfd, 1, 2000);
            continue;
        }
        return -errno;
    }
}

int fdpass_recv(
    int sock_fd,
    uint8_t *payload_out,
    int payload_cap,
    int *payload_len_out,
    int *fds_out,
    int max_fds,
    int *nfds_out,
    int timeout_ms
) {
    if (timeout_ms >= 0) {
        struct pollfd pfd = { .fd = sock_fd, .events = POLLIN, .revents = 0 };
        int pr;
        do {
            pr = poll(&pfd, 1, timeout_ms);
        } while (pr < 0 && errno == EINTR);
        if (pr == 0) return -EAGAIN;
        if (pr < 0) return -errno;
    }

    struct iovec iov;
    iov.iov_base = payload_out;
    iov.iov_len = (size_t)payload_cap;

    union {
        struct cmsghdr align;
        uint8_t buf[CMSG_SPACE(sizeof(int) * 64)];
    } cmsg_u;
    memset(&cmsg_u, 0, sizeof(cmsg_u));

    struct msghdr msg;
    memset(&msg, 0, sizeof(msg));
    msg.msg_iov = &iov;
    msg.msg_iovlen = 1;
    msg.msg_control = cmsg_u.buf;
    msg.msg_controllen = sizeof(cmsg_u.buf);

    int flags = 0;
#ifdef MSG_CMSG_CLOEXEC
    flags |= MSG_CMSG_CLOEXEC;
#endif

    ssize_t n;
    do {
        n = recvmsg(sock_fd, &msg, flags);
    } while (n < 0 && errno == EINTR);
    if (n < 0) return -errno;
    if (payload_len_out) *payload_len_out = (int)n;

    int got_fds = 0;
    for (struct cmsghdr *cmsg = CMSG_FIRSTHDR(&msg); cmsg != NULL; cmsg = CMSG_NXTHDR(&msg, cmsg)) {
        if (cmsg->cmsg_level == SOL_SOCKET && cmsg->cmsg_type == SCM_RIGHTS) {
            size_t data_len = cmsg->cmsg_len - (size_t)((uint8_t *)CMSG_DATA(cmsg) - (uint8_t *)cmsg);
            int count = (int)(data_len / sizeof(int));
            int *src = (int *)CMSG_DATA(cmsg);
            for (int i = 0; i < count; i++) {
                int fd = src[i];
                set_cloexec(fd);
                if (got_fds < max_fds) {
                    fds_out[got_fds++] = fd;
                } else {
                    close(fd);
                }
            }
        }
    }
    if (nfds_out) *nfds_out = got_fds;
    return (int)n;
}

int fdpass_write_all(int fd, const uint8_t *buf, int len) {
    int off = 0;
    while (off < len) {
        ssize_t n = write(fd, buf + off, (size_t)(len - off));
        if (n > 0) {
            off += (int)n;
            continue;
        }
        if (n < 0 && errno == EINTR) continue;
        if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
            struct pollfd pfd = { .fd = fd, .events = POLLOUT, .revents = 0 };
            poll(&pfd, 1, 2000);
            continue;
        }
        return n < 0 ? -errno : -EPIPE;
    }
    return off;
}

int fdpass_read_exact(int fd, uint8_t *buf, int len, int timeout_ms) {
    int off = 0;
    while (off < len) {
        if (timeout_ms >= 0) {
            struct pollfd pfd = { .fd = fd, .events = POLLIN, .revents = 0 };
            int pr;
            do {
                pr = poll(&pfd, 1, timeout_ms);
            } while (pr < 0 && errno == EINTR);
            if (pr == 0) return -EAGAIN;
            if (pr < 0) return -errno;
        }
        ssize_t n = read(fd, buf + off, (size_t)(len - off));
        if (n > 0) {
            off += (int)n;
            continue;
        }
        if (n == 0) return off;
        if (errno == EINTR) continue;
        if (errno == EAGAIN || errno == EWOULDBLOCK) continue;
        return -errno;
    }
    return off;
}

int fdpass_peek_once(int sock_fd, uint8_t *buf, int cap) {
    ssize_t n;
    do {
        n = recv(sock_fd, buf, (size_t)cap, MSG_PEEK | MSG_DONTWAIT);
    } while (n < 0 && errno == EINTR);
    if (n < 0) return -errno;
    return (int)n;
}

int fdpass_peek_line(int sock_fd, uint8_t *buf, int cap, int timeout_ms) {
    int elapsed = 0;
    const int step = 20;
    while (elapsed <= timeout_ms) {
        ssize_t n = recv(sock_fd, buf, (size_t)cap, MSG_PEEK);
        if (n > 0) {
            for (ssize_t i = 0; i + 1 < n; i++) {
                if (buf[i] == '\r' && buf[i + 1] == '\n') {
                    return (int)i;
                }
            }
            // If first byte is TLS handshake (0x16), return negative sentinel? No, return n if full
            if (n >= cap) return (int)n;
        } else if (n == 0) {
            return 0;
        } else if (errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) {
            return -errno;
        }
        struct pollfd pfd = { .fd = sock_fd, .events = POLLIN, .revents = 0 };
        int wait = (timeout_ms - elapsed) < step ? (timeout_ms - elapsed) : step;
        if (wait <= 0) break;
        int pr = poll(&pfd, 1, wait);
        if (pr < 0 && errno != EINTR) return -errno;
        elapsed += step;
    }
    return -EAGAIN;
}
