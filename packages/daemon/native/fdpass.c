// SPDX-License-Identifier: Apache-2.0
// Belljar fd-passing helper: SCM_RIGHTS send/receive and MSG_PEEK over POSIX sockets.
// Uses the OS CMSG_* macros so no msghdr layout is encoded by hand. Cross-built per target with zig cc.

#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdint.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/types.h>
#include <unistd.h>

#define FDPASS_ABI 1
#define FDPASS_MAX_FDS 64
// Same value on every target, unlike EAGAIN (11 on Linux, 35 on Darwin).
#define FDPASS_AGAIN (-100000)

static void set_cloexec(int fd) {
    int flags = fcntl(fd, F_GETFD, 0);
    if (flags >= 0) fcntl(fd, F_SETFD, flags | FD_CLOEXEC);
}

int fdpass_abi(void) { return FDPASS_ABI; }

int fdpass_close(int fd) { return close(fd) < 0 ? -errno : 0; }

int fdpass_dup(int fd) {
    int nfd = fcntl(fd, F_DUPFD_CLOEXEC, 3);
    return nfd < 0 ? -errno : nfd;
}

// Writes two connected AF_UNIX stream fds into out[0], out[1].
int fdpass_socketpair(int *out) {
    if (socketpair(AF_UNIX, SOCK_STREAM, 0, out) < 0) return -errno;
    set_cloexec(out[0]);
    set_cloexec(out[1]);
    return 0;
}

int fdpass_send(int sock_fd, const uint8_t *payload, int payload_len, const int *fds, int nfds) {
    if (nfds < 0 || nfds > FDPASS_MAX_FDS || payload_len <= 0) return -EINVAL;
    struct iovec iov = { .iov_base = (void *)payload, .iov_len = (size_t)payload_len };
    union {
        struct cmsghdr align;
        uint8_t buf[CMSG_SPACE(sizeof(int) * FDPASS_MAX_FDS)];
    } u;
    struct msghdr msg;
    memset(&msg, 0, sizeof(msg));
    msg.msg_iov = &iov;
    msg.msg_iovlen = 1;
    if (nfds > 0) {
        memset(&u, 0, sizeof(u));
        msg.msg_control = u.buf;
        msg.msg_controllen = (socklen_t)CMSG_SPACE(sizeof(int) * (size_t)nfds);
        struct cmsghdr *c = CMSG_FIRSTHDR(&msg);
        c->cmsg_level = SOL_SOCKET;
        c->cmsg_type = SCM_RIGHTS;
        c->cmsg_len = (socklen_t)CMSG_LEN(sizeof(int) * (size_t)nfds);
        memcpy(CMSG_DATA(c), fds, sizeof(int) * (size_t)nfds);
    }
    for (;;) {
        ssize_t n = sendmsg(sock_fd, &msg, 0);
        if (n >= 0) return (int)n;
        if (errno == EINTR) continue;
        if (errno == EAGAIN || errno == EWOULDBLOCK) {
            struct pollfd p = { .fd = sock_fd, .events = POLLOUT, .revents = 0 };
            if (poll(&p, 1, 2000) == 0) return -ETIMEDOUT;
            continue;
        }
        return -errno;
    }
}

// Returns payload bytes received (0 on EOF), FDPASS_AGAIN on timeout. Never read SCM_RIGHTS sockets
// through a plain read(): that discards the ancillary fds.
int fdpass_recv(int sock_fd, uint8_t *payload, int cap, int *fds_out, int max_fds, int *nfds_out, int timeout_ms) {
    *nfds_out = 0;
    if (timeout_ms >= 0) {
        struct pollfd p = { .fd = sock_fd, .events = POLLIN, .revents = 0 };
        int pr;
        do pr = poll(&p, 1, timeout_ms); while (pr < 0 && errno == EINTR);
        if (pr == 0) return FDPASS_AGAIN;
        if (pr < 0) return -errno;
    }
    struct iovec iov = { .iov_base = payload, .iov_len = (size_t)cap };
    union {
        struct cmsghdr align;
        uint8_t buf[CMSG_SPACE(sizeof(int) * FDPASS_MAX_FDS)];
    } u;
    memset(&u, 0, sizeof(u));
    struct msghdr msg;
    memset(&msg, 0, sizeof(msg));
    msg.msg_iov = &iov;
    msg.msg_iovlen = 1;
    msg.msg_control = u.buf;
    msg.msg_controllen = sizeof(u.buf);
    int flags = 0;
#ifdef MSG_CMSG_CLOEXEC
    flags |= MSG_CMSG_CLOEXEC;
#endif
    ssize_t n;
    do n = recvmsg(sock_fd, &msg, flags); while (n < 0 && errno == EINTR);
    if (n < 0) return -errno;
    int got = 0;
    for (struct cmsghdr *c = CMSG_FIRSTHDR(&msg); c != NULL; c = CMSG_NXTHDR(&msg, c)) {
        if (c->cmsg_level != SOL_SOCKET || c->cmsg_type != SCM_RIGHTS) continue;
        int count = (int)((c->cmsg_len - CMSG_LEN(0)) / sizeof(int));
        int *src = (int *)CMSG_DATA(c);
        for (int i = 0; i < count; i++) {
            set_cloexec(src[i]);
            if (got < max_fds) fds_out[got++] = src[i];
            else close(src[i]);
        }
    }
    *nfds_out = got;
    return (int)n;
}

// Copies up to cap unread bytes without consuming them. FDPASS_AGAIN when nothing is buffered yet.
int fdpass_peek(int sock_fd, uint8_t *buf, int cap) {
    ssize_t n;
    do n = recv(sock_fd, buf, (size_t)cap, MSG_PEEK | MSG_DONTWAIT); while (n < 0 && errno == EINTR);
    if (n < 0) return (errno == EAGAIN || errno == EWOULDBLOCK) ? FDPASS_AGAIN : -errno;
    return (int)n;
}
