// SPDX-License-Identifier: Apache-2.0
/* Host harness for guest/init-cdp.h; built and run by fork-and-hibernate.test.ts. */
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>

#include "init-cdp.h"

#define PROBE "{\"id\":2147483000,\"method\":\"Browser.getVersion\"}"

static void write_frame(int fd, const char *s) { assert(write_all(fd, s, strlen(s) + 1)); }

static size_t read_all(int fd, char *out, size_t cap) {
    size_t used = 0;
    ssize_t n;
    while (used < cap && (n = read(fd, out + used, cap - used)) > 0) used += (size_t)n;
    return used;
}

int main(void) {
    int to_chrome[2], from_chrome[2];
    assert(pipe(to_chrome) == 0 && pipe(from_chrome) == 0);

    pid_t writer = fork();
    if (writer == 0) {
        /* A busy live page: a 40 KiB event, a stale reply, the probe reply, then an event split mid-write. */
        const char head[] = "{\"method\":\"Network.webSocketFrameReceived\",\"params\":{\"d\":\"";
        size_t big_len = 40 * 1024;
        char *big = malloc(big_len + 1);
        memset(big, 'x', big_len);
        memcpy(big, head, strlen(head));
        memcpy(big + big_len - 3, "\"}}", 3);
        big[big_len] = '\0';
        write_frame(from_chrome[1], big);
        write_frame(from_chrome[1], "{\"id\":7,\"result\":{}}");
        write_frame(from_chrome[1], "{\"id\":2147483000,\"result\":{\"product\":\"Chrome/159.0\"}}");
        const char *split = "{\"method\":\"Page.frameNavigated\"}";
        assert(write_all(from_chrome[1], split, 12));
        usleep(100 * 1000);
        write_frame(from_chrome[1], split + 12);
        usleep(100 * 1000);
        write_frame(from_chrome[1], "{\"method\":\"next\"}");
        _exit(0);
    }
    close(from_chrome[1]);

    char resp[256] = {0};
    assert(send_cdp_and_wait_response(to_chrome[1], from_chrome[0], 0, 2147483000, PROBE, resp, sizeof(resp), 5000));
    assert(strstr(resp, "Chrome/159.0") != NULL);

    /* Whatever the probe left in the pipe starts on a frame boundary: only whole frames remain. */
    char rest[512] = {0};
    size_t n = read_all(from_chrome[0], rest, sizeof(rest));
    waitpid(writer, NULL, 0);
    assert(n > 0 && rest[n - 1] == '\0');
    const char *last = NULL;
    for (size_t i = 0; i < n; i += strlen(rest + i) + 1) {
        assert(strncmp(rest + i, "{\"method\":", 10) == 0 && rest[i + strlen(rest + i) - 1] == '}');
        last = rest + i;
    }
    assert(last && strcmp(last, "{\"method\":\"next\"}") == 0);

    /* Host NDJSON becomes NUL frames; a command cut off by a vsock reset is NUL-terminated exactly once. */
    bool mid = false;
    char host[] = "{\"id\":1}\n{\"id\":2,\"meth";
    assert(forward_host_bytes(to_chrome[1], host, strlen(host), &mid) && mid);
    assert(terminate_partial_host_frame(to_chrome[1], &mid) && !mid);
    assert(terminate_partial_host_frame(to_chrome[1], &mid));
    close(to_chrome[1]);
    char got[256] = {0};
    size_t g = read_all(to_chrome[0], got, sizeof(got));
    const char want[] = PROBE "\0{\"id\":1}\0{\"id\":2,\"meth";
    assert(g == sizeof(want) && memcmp(got, want, g) == 0);

    printf("INIT_CDP_OK\n");
    return 0;
}
