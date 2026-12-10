// SPDX-License-Identifier: Apache-2.0
/*
 * Belljar NIC-less Firecracker Guest PID 1 Bootstrap Agent (belljar-guest-v1)
 *
 * Security & lifecycle invariants:
 * - Mounts /proc, /sys, /dev, /dev/shm, and fresh /tmp tmpfs; brings up lo only (zero NICs).
 * - Listens on AF_VSOCK VMADDR_CID_ANY port 5001 (host-initiated control plane).
 * - Starts in UNBOUND state and emits GUEST_READY with VMGenID fork count, CRNG reseed status,
 *   and NIC count.
 * - On BIND(leaseId, generation, nonce, imageDigest, policyDigest, hostTimeMs, entropyHex, ...):
 *   1. Mixes host-supplied entropy into /dev/urandom and forces a CRNG reseed (RNDRESEEDCRNG).
 *   2. Reports crngReseeded only if that reseed succeeded or the kernel logged a new "virtual machine fork"
 *      (VMGenID) since the last BIND; with requireVmgenidReseed it refuses BIND otherwise.
 *      Steps CLOCK_REALTIME to hostTimeMs when it is off by more than 1 s (a restored snapshot resumes with
 *      the wall clock of the moment it was taken) and reports clockSynced / clockSkewMs.
 *   3. Starts local 127.0.0.1 loopback proxy forwarding Chrome egress over AF_VSOCK CID 2 port 5002
 *      (mapped by Firecracker to host <vm.sock>_5002 -> HostEgressBroker; never tunneled on 5001).
 *   4. Drops root privileges to unprivileged browser UID/GID (default 1000:1000) before exec'ing
 *      full Chrome with --remote-debugging-pipe (fd 3/4) and empty profile.
 *   5. Verifies Chrome exec + live CDP Browser.getVersion handshake before reporting chromeReady:true
 *      with distinct chromeDigest read from BELLJAR_CHROME_DIGEST or /etc/belljar-chrome-digest.
 *   6. Bridges bounded NDJSON CDP frames on port 5001 <-> NUL-delimited pipe fd 3/4 using full-loop
 *      write_all() so short writes never drop bytes.
 * - Snapshot/restore safe: when the host side of port 5001 drops (Firecracker resets vsock streams on
 *   snapshot restore) while Chrome is still alive, Chrome, its fd 3/4 pipe, and the egress proxy stay up.
 *   The next host connection gets GUEST_READY state RESTORED, a fresh BIND, and the same live Chrome.
 * - PREWARM(hostTimeMs, entropyHex) in the UNBOUND state (a pool VM restored from the shared base snapshot):
 *   reseeds the CRNG (refusing to go on without proof), sets the clock, launches Chrome on about:blank with
 *   egress still sealed, and answers PREWARMED; the following BIND on the same stream takes that Chrome.
 * - Port 5003 (host-only maintenance) answers one {"type":"DROP_CACHES"} line per connection: it writes 3 to
 *   /proc/sys/vm/drop_caches so clean page cache is freed before a hibernation snapshot (with init_on_free=1
 *   those pages are zero and the host punches them out of mem.bin). Older hosts never connect to it.
 * - belljar.snapshot_capable=1 reads the Chrome install, the shared libraries the loader resolves for it, and
 *   the fontconfig cache into the page cache before listening (no Chrome process ever runs in the template),
 *   so a base snapshot captures warm pages that every restored clone shares copy-on-write.
 *
 * Build static Linux x86_64 guest binary:
 *   gcc -O2 -Wall -Wextra -static packages/sandbox/guest/init.c -o root/init
 */

#define _GNU_SOURCE
#include <arpa/inet.h>
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <limits.h>
#include <linux/random.h>
#include <linux/vm_sockets.h>
#include <net/if.h>
#include <net/route.h>
#include <netinet/in.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/klog.h>
#include <sys/mount.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#include "init-cdp.h"
#include "init-json.h"

#define BELLJAR_PROTOCOL "belljar-guest-v1"
#define VSOCK_CONTROL_PORT 5001
#define VSOCK_EGRESS_PORT 5002
#define VSOCK_MAINTENANCE_PORT 5003
#define MAINTENANCE_READ_TIMEOUT_MS 500
#define LOCAL_PROXY_PORT 18080
#define MAX_LINE_BYTES 65536
#define CHROME_READY_TIMEOUT_MS 15000
#define DEFAULT_BROWSER_UID 1000u
#define DEFAULT_BROWSER_GID 1000u
#define RESTORE_PROBE_ID 2147483000
#define STALE_DRAIN_TIMEOUT_MS 500
#define CLOCK_SYNC_TOLERANCE_MS 1000LL
#if defined(__aarch64__)
#define BELLJAR_LD_SO "/lib/ld-linux-aarch64.so.1"
#else
#define BELLJAR_LD_SO "/lib64/ld-linux-x86-64.so.2"
#endif
#ifndef RNDRESEEDCRNG
#define RNDRESEEDCRNG _IO('R', 0x07)
#endif

static bool g_page_cache_warmed = false;

static bool write_cstr(int fd, const char *s) {
    return write_all(fd, s, strlen(s));
}

static bool read_line_raw(int fd, char *out, size_t max_len) {
    if (max_len < 2) return false;
    size_t pos = 0;
    while (pos + 1 < max_len) {
        char ch = 0;
        ssize_t n = read(fd, &ch, 1);
        if (n < 0) {
            if (errno == EINTR) continue;
            return false;
        }
        if (n == 0) {
            break;
        }
        out[pos++] = ch;
        if (ch == '\n') {
            break;
        }
    }
    out[pos] = '\0';
    return pos > 0;
}

static bool read_trimmed_file(const char *path, char *out, size_t out_len) {
    if (!path || out_len < 2) return false;
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return false;
    ssize_t n = read(fd, out, out_len - 1);
    close(fd);
    if (n <= 0) return false;
    out[n] = '\0';
    while (n > 0 && (out[n - 1] == '\n' || out[n - 1] == '\r' || out[n - 1] == ' ' || out[n - 1] == '\t')) {
        out[--n] = '\0';
    }
    return n > 0;
}

static void copy_cstr(char *dst, size_t dst_len, const char *src) {
    if (!dst || dst_len == 0) return;
    if (!src) {
        dst[0] = '\0';
        return;
    }
    size_t n = strnlen(src, dst_len - 1);
    if (n > 0) {
        memcpy(dst, src, n);
    }
    dst[n] = '\0';
}

static void load_chrome_digest(char *out, size_t out_len) {
    const char *env_val = getenv("BELLJAR_CHROME_DIGEST");
    if (env_val && env_val[0] != '\0') {
        copy_cstr(out, out_len, env_val);
        return;
    }
    const char *path = getenv("BELLJAR_CHROME_DIGEST_PATH");
    if (!path || path[0] == '\0') {
        path = "/etc/belljar-chrome-digest";
    }
    if (read_trimmed_file(path, out, out_len)) {
        return;
    }
    copy_cstr(out, out_len, "missing-chrome-digest");
}

static void load_chrome_version(char *out, size_t out_len) {
    const char *env_val = getenv("BELLJAR_CHROME_VERSION");
    if (env_val && env_val[0] != '\0') {
        copy_cstr(out, out_len, env_val);
        return;
    }
    if (read_trimmed_file("/etc/belljar-chrome-version", out, out_len)) {
        return;
    }
    copy_cstr(out, out_len, "unknown");
}

static unsigned int parse_env_uint(const char *name, unsigned int fallback) {
    const char *raw = getenv(name);
    if (!raw || raw[0] == '\0') return fallback;
    char *end = NULL;
    unsigned long v = strtoul(raw, &end, 10);
    if (end == raw || *end != '\0') return fallback;
    return (unsigned int)v;
}

static int count_kernel_vmfork_reseeds(void) {
    static char buf[131072];
    int n = klogctl(3, buf, (int)sizeof(buf) - 1);
    int count = 0;
    if (n > 0) {
        buf[n] = '\0';
        for (char *p = buf; (p = strstr(p, "virtual machine fork")) != NULL; p += 20) {
            count++;
        }
    }
    return count;
}

static int count_non_loopback_nics(void) {
    DIR *dir = opendir("/sys/class/net");
    if (dir) {
        int count = 0;
        struct dirent *ent;
        while ((ent = readdir(dir)) != NULL) {
            if (strcmp(ent->d_name, ".") == 0 || strcmp(ent->d_name, "..") == 0 || strcmp(ent->d_name, "lo") == 0 ||
                strcmp(ent->d_name, "bonding_masters") == 0) {
                continue;
            }
            /*
             * Count only device-backed ARPHRD_ETHER (type 1) interfaces. Kernel pseudo-interfaces
             * (sit0, tunl0, ip6tnl0, gre0, gretap0, erspan0) have no `device` link. An unreadable
             * `type` is counted so the 0-NIC assertion fails closed.
             */
            char path[320];
            char type_value[16];
            snprintf(path, sizeof(path), "/sys/class/net/%s/type", ent->d_name);
            if (!read_trimmed_file(path, type_value, sizeof(type_value))) {
                count++;
                continue;
            }
            if (strcmp(type_value, "1") != 0) continue;
            snprintf(path, sizeof(path), "/sys/class/net/%s/device", ent->d_name);
            if (access(path, F_OK) == 0) count++;
        }
        closedir(dir);
        return count;
    }
    int count = 0;
    if (access("/sys/class/net/eth0", F_OK) == 0) count++;
    if (access("/sys/class/net/ens3", F_OK) == 0) count++;
    return count;
}

static bool is_page_cache_warm(void) {
    if (g_page_cache_warmed) return true;
    const char *env_val = getenv("BELLJAR_CHROME_PAGE_CACHE_WARM");
    if (env_val && strcmp(env_val, "1") == 0) return true;
    return access("/run/belljar-page-cache-warm", F_OK) == 0;
}

static bool cmdline_has_token(const char *token) {
    char cmdline[4096];
    if (!read_trimmed_file("/proc/cmdline", cmdline, sizeof(cmdline))) {
        return false;
    }
    size_t tok_len = strlen(token);
    const char *p = cmdline;
    while ((p = strstr(p, token)) != NULL) {
        bool left_ok = (p == cmdline) || isspace((unsigned char)*(p - 1));
        char after = p[tok_len];
        bool right_ok = (after == '\0') || isspace((unsigned char)after);
        if (left_ok && right_ok) return true;
        p += tok_len;
    }
    return false;
}

static bool is_flag_enabled(const char *env_name, const char *cmdline_tok_a, const char *cmdline_tok_b) {
    const char *env_val = getenv(env_name);
    if (env_val && (strcmp(env_val, "1") == 0 || strcmp(env_val, "true") == 0)) {
        return true;
    }
    return cmdline_has_token(cmdline_tok_a) || cmdline_has_token(cmdline_tok_b);
}

static bool is_warm_chrome_enabled(void) {
    return is_flag_enabled("BELLJAR_WARM_CHROME", "BELLJAR_WARM_CHROME=1", "belljar.warm_chrome=1");
}

static bool is_snapshot_capable(void) {
    return is_flag_enabled("BELLJAR_SNAPSHOT_CAPABLE", "BELLJAR_SNAPSHOT_CAPABLE=1", "belljar.snapshot_capable=1");
}

static void warm_file(const char *path) {
    static char buf[1 << 16];
    struct stat st;
    if (stat(path, &st) != 0 || !S_ISREG(st.st_mode)) return;
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return;
    while (read(fd, buf, sizeof(buf)) > 0) {
    }
    close(fd);
}

static void warm_dir_files(const char *dir_path) {
    DIR *dir = opendir(dir_path);
    if (!dir) return;
    struct dirent *ent;
    while ((ent = readdir(dir)) != NULL) {
        char path[PATH_MAX];
        int len = snprintf(path, sizeof(path), "%s/%s", dir_path, ent->d_name);
        if (len > 0 && (size_t)len < sizeof(path)) warm_file(path);
    }
    closedir(dir);
}

/* Reads every shared library the dynamic loader resolves for `binary` (`ld.so --list` runs none of its code). */
static void warm_shared_libraries(const char *binary) {
    int out[2];
    if (pipe2(out, O_CLOEXEC) != 0) return;
    pid_t pid = fork();
    if (pid == 0) {
        int devnull = open("/dev/null", O_WRONLY);
        if (dup2(out[1], 1) < 0 || devnull < 0 || dup2(devnull, 2) < 0) _exit(126);
        execl(BELLJAR_LD_SO, BELLJAR_LD_SO, "--list", binary, (char *)NULL);
        _exit(127);
    }
    close(out[1]);
    if (pid < 0) {
        close(out[0]);
        return;
    }
    FILE *listing = fdopen(out[0], "r");
    if (!listing) {
        close(out[0]);
    } else {
        /* Lines look like "\tlibfoo.so.1 => /usr/lib/libfoo.so.1 (0x...)" or "\t/lib64/ld-linux.so.2 (0x...)". */
        char line[PATH_MAX + 128];
        while (fgets(line, sizeof(line), listing)) {
            char *path = strstr(line, "=> ");
            path = path ? path + 3 : line;
            while (*path == ' ' || *path == '\t') path++;
            if (*path != '/') continue;
            path[strcspn(path, " \n")] = '\0';
            warm_file(path);
        }
        fclose(listing);
    }
    while (waitpid(pid, NULL, 0) < 0 && errno == EINTR) {
    }
}

/*
 * Warms what a Chrome launch reads so a base snapshot captures it in page cache: the install dir, the shared
 * libraries the loader resolves for the Chrome binary, and the fontconfig configuration and cache.
 */
static void warm_chrome_page_cache(const char *chrome_path) {
    char resolved[PATH_MAX];
    if (!realpath(chrome_path, resolved)) return;
    char *slash = strrchr(resolved, '/');
    if (!slash || slash == resolved) return;
    *slash = '\0';
    warm_dir_files(resolved);
    char binary[PATH_MAX];
    int len = snprintf(binary, sizeof(binary), "%s/chrome", resolved);
    if (len > 0 && (size_t)len < sizeof(binary) && access(binary, X_OK) == 0) {
        warm_shared_libraries(binary);
    }
    warm_dir_files("/etc/fonts");
    warm_dir_files("/etc/fonts/conf.d");
    warm_dir_files("/var/cache/fontconfig");
    g_page_cache_warmed = true;
}

static bool is_gpu_lavapipe_enabled(void) {
    return is_flag_enabled("BELLJAR_GPU_LAVAPIPE", "BELLJAR_GPU_LAVAPIPE=1", "belljar.gpu_lavapipe=1");
}

static bool cmdline_get_value(const char *key, char *out, size_t out_len) {
    if (!key || !out || out_len < 2) return false;
    char cmdline[4096];
    if (!read_trimmed_file("/proc/cmdline", cmdline, sizeof(cmdline))) {
        return false;
    }
    size_t key_len = strlen(key);
    const char *p = cmdline;
    while ((p = strstr(p, key)) != NULL) {
        bool left_ok = (p == cmdline) || isspace((unsigned char)*(p - 1));
        if (left_ok) {
            const char *val = p + key_len;
            size_t len = 0;
            while (val[len] != '\0' && !isspace((unsigned char)val[len])) {
                len++;
            }
            if (len == 0 || len >= out_len) {
                return false;
            }
            memcpy(out, val, len);
            out[len] = '\0';
            return true;
        }
        p += key_len;
    }
    return false;
}

static bool is_netns_tap_enabled(void) {
    return is_flag_enabled("BELLJAR_NETNS_TAP", "BELLJAR_NETNS_TAP=1", "belljar.netns_tap=1");
}

static bool write_resolv_conf(const char *gw_ip) {
    char content[128];
    int n = snprintf(content, sizeof(content), "nameserver %s\n", gw_ip);
    if (n <= 0 || (size_t)n >= sizeof(content)) {
        return false;
    }

    int fd = open("/etc/resolv.conf", O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
    if (fd >= 0) {
        bool ok = write_all(fd, content, (size_t)n);
        close(fd);
        if (ok) return true;
    }

    /* Fallback for read-only ext4 rootfs: write into /tmp tmpfs and bind-mount over /etc/resolv.conf. */
    const char *tmp_resolv = "/tmp/belljar-resolv.conf";
    int tmp_fd = open(tmp_resolv, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
    if (tmp_fd < 0) {
        return false;
    }
    bool wrote = write_all(tmp_fd, content, (size_t)n);
    close(tmp_fd);
    if (!wrote) {
        return false;
    }
    (void)chmod(tmp_resolv, 0644);
    if (mount(tmp_resolv, "/etc/resolv.conf", NULL, MS_BIND, NULL) != 0) {
        fprintf(stderr, "belljar-init: bind-mount /etc/resolv.conf failed: errno=%d\n", errno);
        return false;
    }
    return true;
}

static bool configure_netns_tap_eth0(const char *guest_ip, const char *gw_ip, int mtu) {
    if (!guest_ip || guest_ip[0] == '\0' || !gw_ip || gw_ip[0] == '\0') {
        return false;
    }
    if (mtu < 576 || mtu > 9000) {
        mtu = 1280;
    }

    struct in_addr guest_in;
    struct in_addr gw_in;
    if (inet_pton(AF_INET, guest_ip, &guest_in) != 1 || inet_pton(AF_INET, gw_ip, &gw_in) != 1) {
        fprintf(stderr, "belljar-init: invalid netns_tap IPv4 address\n");
        return false;
    }

    int fd = socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, 0);
    if (fd < 0) {
        return false;
    }

    struct ifreq ifr;
    struct sockaddr_in sin;

    /* 1. Assign guest IPv4 address to eth0 */
    memset(&ifr, 0, sizeof(ifr));
    copy_cstr(ifr.ifr_name, sizeof(ifr.ifr_name), "eth0");
    memset(&sin, 0, sizeof(sin));
    sin.sin_family = AF_INET;
    sin.sin_addr = guest_in;
    memcpy(&ifr.ifr_addr, &sin, sizeof(sin));
    if (ioctl(fd, SIOCSIFADDR, &ifr) != 0) {
        fprintf(stderr, "belljar-init: SIOCSIFADDR(eth0) failed: errno=%d\n", errno);
        close(fd);
        return false;
    }

    /* 2. Assign /30 netmask (255.255.255.252) */
    memset(&ifr, 0, sizeof(ifr));
    copy_cstr(ifr.ifr_name, sizeof(ifr.ifr_name), "eth0");
    memset(&sin, 0, sizeof(sin));
    sin.sin_family = AF_INET;
    sin.sin_addr.s_addr = htonl(0xFFFFFFFCu);
    memcpy(&ifr.ifr_netmask, &sin, sizeof(sin));
    if (ioctl(fd, SIOCSIFNETMASK, &ifr) != 0) {
        fprintf(stderr, "belljar-init: SIOCSIFNETMASK(eth0) failed: errno=%d\n", errno);
        close(fd);
        return false;
    }

    /* 3. Set MTU (default 1280 so 1200-byte QUIC Initial packets never fragment) */
    memset(&ifr, 0, sizeof(ifr));
    copy_cstr(ifr.ifr_name, sizeof(ifr.ifr_name), "eth0");
    ifr.ifr_mtu = mtu;
    if (ioctl(fd, SIOCSIFMTU, &ifr) != 0) {
        fprintf(stderr, "belljar-init: SIOCSIFMTU(eth0) failed: errno=%d\n", errno);
        close(fd);
        return false;
    }

    /* 4. Bring eth0 UP */
    memset(&ifr, 0, sizeof(ifr));
    copy_cstr(ifr.ifr_name, sizeof(ifr.ifr_name), "eth0");
    if (ioctl(fd, SIOCGIFFLAGS, &ifr) != 0) {
        fprintf(stderr, "belljar-init: SIOCGIFFLAGS(eth0) failed: errno=%d\n", errno);
        close(fd);
        return false;
    }
    ifr.ifr_flags = (short)(ifr.ifr_flags | IFF_UP | IFF_RUNNING);
    if (ioctl(fd, SIOCSIFFLAGS, &ifr) != 0) {
        fprintf(stderr, "belljar-init: SIOCSIFFLAGS(eth0) failed: errno=%d\n", errno);
        close(fd);
        return false;
    }

    /* 5. Install default route via per-VM gateway IP */
    struct rtentry rt;
    memset(&rt, 0, sizeof(rt));
    memset(&sin, 0, sizeof(sin));
    sin.sin_family = AF_INET;
    sin.sin_addr.s_addr = htonl(INADDR_ANY);
    memcpy(&rt.rt_dst, &sin, sizeof(sin));
    memcpy(&rt.rt_genmask, &sin, sizeof(sin));
    sin.sin_addr = gw_in;
    memcpy(&rt.rt_gateway, &sin, sizeof(sin));
    rt.rt_flags = RTF_UP | RTF_GATEWAY;
    char dev_name[] = "eth0";
    rt.rt_dev = dev_name;
    if (ioctl(fd, SIOCADDRT, &rt) != 0 && errno != EEXIST) {
        fprintf(stderr, "belljar-init: SIOCADDRT(eth0) failed: errno=%d\n", errno);
        close(fd);
        return false;
    }

    close(fd);
    return write_resolv_conf(gw_ip);
}

static bool is_xvfb_enabled(void) {
    return is_flag_enabled("BELLJAR_XVFB", "BELLJAR_XVFB=1", "belljar.xvfb=1");
}

static void build_clean_user_agent(
    const char *override_ua,
    const char *engine_version,
    char *out,
    size_t out_len
) {
    const char *src = override_ua;
    if (!src || src[0] == '\0') {
        src = getenv("BELLJAR_USER_AGENT");
    }
    if (src && src[0] != '\0') {
        const char *headless = strstr(src, "HeadlessChrome/");
        if (headless) {
            size_t prefix_len = (size_t)(headless - src);
            if (prefix_len > 160) prefix_len = 160;
            snprintf(out, out_len, "%.*sChrome/%.160s", (int)prefix_len, src, headless + 15);
            return;
        }
        snprintf(out, out_len, "%.320s", src);
        return;
    }
    unsigned int major = 140;
    if (engine_version && isdigit((unsigned char)engine_version[0])) {
        unsigned long parsed = strtoul(engine_version, NULL, 10);
        if (parsed >= 80 && parsed <= 999) {
            major = (unsigned int)parsed;
        }
    }
    snprintf(
        out,
        out_len,
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/%u.0.0.0 Safari/537.36",
        major
    );
}

static pid_t start_guest_xvfb(void) {
    if (access("/usr/bin/Xvfb", X_OK) != 0) {
        return -1;
    }
    mkdir("/tmp/.X11-unix", 01777);
    chmod("/tmp/.X11-unix", 01777);
    pid_t pid = fork();
    if (pid == 0) {
        int devnull = open("/dev/null", O_RDWR);
        if (devnull >= 0) {
            (void)dup2(devnull, 0);
            (void)dup2(devnull, 1);
            (void)dup2(devnull, 2);
            if (devnull > 2) close(devnull);
        }
        char *const xvfb_argv[] = {
            (char *)"/usr/bin/Xvfb",
            (char *)":99",
            (char *)"-screen",
            (char *)"0",
            (char *)"1440x900x24",
            (char *)"-nolisten",
            (char *)"tcp",
            (char *)"-noreset",
            NULL,
        };
        execv(xvfb_argv[0], xvfb_argv);
        _exit(127);
    }
    if (pid < 0) return -1;

    int64_t deadline = monotonic_ms() + 1000;
    while (monotonic_ms() < deadline) {
        if (access("/tmp/.X11-unix/X99", F_OK) == 0) {
            return pid;
        }
        int st = 0;
        if (waitpid(pid, &st, WNOHANG) == pid) {
            return -1;
        }
        struct timespec ts = { .tv_sec = 0, .tv_nsec = 10000000 };
        nanosleep(&ts, NULL);
    }
    kill(pid, SIGKILL);
    waitpid(pid, NULL, 0);
    return -1;
}

static void bring_up_loopback(void) {
    int fd = socket(AF_INET, SOCK_DGRAM, 0);
    if (fd < 0) return;
    struct ifreq ifr;
    memset(&ifr, 0, sizeof(ifr));
    strncpy(ifr.ifr_name, "lo", IFNAMSIZ - 1);
    if (ioctl(fd, SIOCGIFFLAGS, &ifr) == 0) {
        ifr.ifr_flags |= IFF_UP | IFF_RUNNING;
        ioctl(fd, SIOCSIFFLAGS, &ifr);
    }
    close(fd);
}

/*
 * Mixes host entropy into the input pool, then forces an immediate CRNG reseed from it. A plain write only
 * mixes; without the reseed every clone of one memory image keeps drawing from identical CRNG state for up to
 * a minute. Returns true only if the reseed ioctl succeeded.
 */
static bool mix_host_entropy_and_reseed(const char *hex) {
    if (!hex || strlen(hex) < 64) return false;
    uint8_t raw[32];
    for (int i = 0; i < 32; i++) {
        unsigned int b = 0;
        if (sscanf(hex + i * 2, "%2x", &b) != 1) return false;
        raw[i] = (uint8_t)b;
    }
    int fd = open("/dev/urandom", O_WRONLY | O_CLOEXEC);
    if (fd < 0) return false;
    bool reseeded = write_all(fd, raw, sizeof(raw)) && ioctl(fd, RNDRESEEDCRNG, 0) == 0;
    close(fd);
    return reseeded;
}

/*
 * Steps CLOCK_REALTIME to the host wall clock when they disagree by more than CLOCK_SYNC_TOLERANCE_MS: a VM
 * restored from a snapshot resumes with the clock of the moment the snapshot was taken (TLS "not yet valid",
 * wrong cookie expiry). Returns whether the guest clock now agrees; *skew_ms gets host minus guest.
 */
static bool sync_guest_clock(long host_ms, long long *skew_ms) {
    *skew_ms = 0;
    if (host_ms <= 0) return false;
    struct timespec now;
    if (clock_gettime(CLOCK_REALTIME, &now) != 0) return false;
    *skew_ms = (long long)host_ms - ((long long)now.tv_sec * 1000LL + now.tv_nsec / 1000000L);
    if (llabs(*skew_ms) <= CLOCK_SYNC_TOLERANCE_MS) return true;
    struct timespec host = { .tv_sec = (time_t)(host_ms / 1000), .tv_nsec = (host_ms % 1000) * 1000000L };
    return clock_settime(CLOCK_REALTIME, &host) == 0;
}

static void pump_egress_connection(int client_fd) {
    int vsock_fd = socket(AF_VSOCK, SOCK_STREAM, 0);
    if (vsock_fd < 0) {
        close(client_fd);
        return;
    }
    struct sockaddr_vm host_addr;
    memset(&host_addr, 0, sizeof(host_addr));
    host_addr.svm_family = AF_VSOCK;
    host_addr.svm_cid = VMADDR_CID_HOST;
    host_addr.svm_port = VSOCK_EGRESS_PORT;

    if (connect(vsock_fd, (const struct sockaddr *)&host_addr, sizeof(host_addr)) != 0) {
        close(vsock_fd);
        close(client_fd);
        return;
    }

    /*
     * Half-close aware: POLLHUP/POLLERR are treated as "read now", so bytes queued behind a FIN (close-delimited
     * HTTP bodies, TLS close_notify) are drained before EOF. A clean EOF on one side becomes shutdown(SHUT_WR)
     * on the other; the pump ends once both directions reach EOF or any read/write fails. A read direction
     * that has ended is parked with fd = -1, which poll() ignores.
     */
    const int fds[2] = { client_fd, vsock_fd };
    struct pollfd pfds[2] = {
        { .fd = client_fd, .events = POLLIN },
        { .fd = vsock_fd, .events = POLLIN },
    };
    char buf[16384];
    int open_dirs = 2;
    bool failed = false;
    while (open_dirs > 0 && !failed) {
        int rc = poll(pfds, 2, -1);
        if (rc < 0) {
            if (errno == EINTR) continue;
            break;
        }
        for (int i = 0; i < 2 && !failed; i++) {
            if (pfds[i].fd < 0 || !(pfds[i].revents & (POLLIN | POLLHUP | POLLERR))) continue;
            int dst_fd = fds[1 - i];
            ssize_t n = read(fds[i], buf, sizeof(buf));
            if (n > 0) {
                if (!write_all(dst_fd, buf, (size_t)n)) failed = true;
            } else if (n == 0) {
                shutdown(dst_fd, SHUT_WR);
                pfds[i].fd = -1;
                open_dirs--;
            } else if (errno != EINTR && errno != EAGAIN) {
                failed = true;
            }
        }
    }
    close(vsock_fd);
    close(client_fd);
}

static pid_t start_loopback_egress_proxy(void) {
    pid_t pid = fork();
    if (pid != 0) return pid;

    int srv = socket(AF_INET, SOCK_STREAM, 0);
    if (srv < 0) _exit(1);
    int opt = 1;
    setsockopt(srv, SOL_SOCKET, SO_REUSEADDR, &opt, sizeof(opt));

    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    addr.sin_port = htons(LOCAL_PROXY_PORT);

    if (bind(srv, (const struct sockaddr *)&addr, sizeof(addr)) != 0 || listen(srv, 64) != 0) {
        _exit(2);
    }
    signal(SIGCHLD, SIG_IGN);
    for (;;) {
        int c = accept(srv, NULL, NULL);
        if (c < 0) continue;
        if (fork() == 0) {
            close(srv);
            pump_egress_connection(c);
            _exit(0);
        }
        close(c);
    }
}

static bool probe_chrome_cdp_ready(
    int to_chrome_fd,
    int from_chrome_fd,
    pid_t chrome_pid,
    int probe_id,
    char *engine_version,
    size_t engine_version_len,
    int timeout_ms
) {
    char probe_cmd[96];
    int probe_len = snprintf(
        probe_cmd,
        sizeof(probe_cmd),
        "{\"id\":%d,\"method\":\"Browser.getVersion\"}",
        probe_id
    );
    if (probe_len <= 0 || (size_t)probe_len >= sizeof(probe_cmd)) {
        return false;
    }
    char resp[4096] = {0};
    if (!send_cdp_and_wait_response(
            to_chrome_fd,
            from_chrome_fd,
            chrome_pid,
            probe_id,
            probe_cmd,
            resp,
            sizeof(resp),
            timeout_ms
        )) {
        return false;
    }
    char product[128] = {0};
    if (extract_json_string(resp, "product", product, sizeof(product))) {
        const char *slash = strchr(product, '/');
        const char *ver = slash ? slash + 1 : product;
        if (ver[0] != '\0') {
            copy_cstr(engine_version, engine_version_len, ver);
        }
    }
    return true;
}

typedef struct {
    pid_t pid;
    pid_t xvfb_pid;
    int to_fd;
    int from_fd;
    bool ready;
    bool preattached_ready;
    const char *err_msg;
    /* fork+exec to the first Browser.getVersion reply, and the preattach round trips (guest monotonic ms). */
    int64_t launch_ms;
    int64_t preattach_ms;
    char engine_version[128];
    char preattached_target_id[128];
    char preattached_session_id[128];
} ChromeInstance;

static bool preattach_blank_target_steps(ChromeInstance *inst) {
    char resp[4096] = {0};
    if (!send_cdp_and_wait_response(
            inst->to_fd,
            inst->from_fd,
            inst->pid,
            2,
            "{\"id\":2,\"method\":\"Target.createTarget\",\"params\":{\"url\":\"about:blank\"}}",
            resp,
            sizeof(resp),
            CHROME_READY_TIMEOUT_MS
        )) {
        return false;
    }
    if (!extract_json_string(resp, "targetId", inst->preattached_target_id, sizeof(inst->preattached_target_id)) ||
        inst->preattached_target_id[0] == '\0') {
        return false;
    }

    char attach_cmd[320];
    int attach_len = snprintf(
        attach_cmd,
        sizeof(attach_cmd),
        "{\"id\":3,\"method\":\"Target.attachToTarget\",\"params\":{\"targetId\":\"%s\",\"flatten\":true}}",
        inst->preattached_target_id
    );
    if (attach_len <= 0 || (size_t)attach_len >= sizeof(attach_cmd)) {
        return false;
    }
    memset(resp, 0, sizeof(resp));
    if (!send_cdp_and_wait_response(
            inst->to_fd,
            inst->from_fd,
            inst->pid,
            3,
            attach_cmd,
            resp,
            sizeof(resp),
            CHROME_READY_TIMEOUT_MS
        )) {
        return false;
    }
    if (!extract_json_string(resp, "sessionId", inst->preattached_session_id, sizeof(inst->preattached_session_id)) ||
        inst->preattached_session_id[0] == '\0') {
        inst->preattached_target_id[0] = '\0';
        return false;
    }

    char enable_cmd[320];
    int enable_len = snprintf(
        enable_cmd,
        sizeof(enable_cmd),
        "{\"id\":4,\"sessionId\":\"%s\",\"method\":\"Page.enable\"}",
        inst->preattached_session_id
    );
    if (enable_len > 0 && (size_t)enable_len < sizeof(enable_cmd)) {
        (void)send_cdp_and_wait_response(
            inst->to_fd,
            inst->from_fd,
            inst->pid,
            4,
            enable_cmd,
            NULL,
            0,
            CHROME_READY_TIMEOUT_MS
        );
    }

    inst->preattached_ready = true;
    return true;
}

static bool preattach_clean_blank_target(ChromeInstance *inst) {
    if (!inst || !inst->ready || inst->to_fd < 0 || inst->from_fd < 0) {
        return false;
    }
    int64_t start = monotonic_ms();
    bool ok = preattach_blank_target_steps(inst);
    inst->preattach_ms = monotonic_ms() - start;
    return ok;
}

static bool verify_preattached_blank_target(ChromeInstance *inst) {
    if (!inst || !inst->preattached_ready || inst->preattached_target_id[0] == '\0' ||
        inst->preattached_session_id[0] == '\0') {
        return false;
    }
    char info_cmd[320];
    int info_len = snprintf(
        info_cmd,
        sizeof(info_cmd),
        "{\"id\":5,\"method\":\"Target.getTargetInfo\",\"params\":{\"targetId\":\"%s\"}}",
        inst->preattached_target_id
    );
    if (info_len <= 0 || (size_t)info_len >= sizeof(info_cmd)) {
        return false;
    }
    char resp[4096] = {0};
    if (!send_cdp_and_wait_response(
            inst->to_fd,
            inst->from_fd,
            inst->pid,
            5,
            info_cmd,
            resp,
            sizeof(resp),
            2000
        )) {
        return false;
    }
    char target_url[256] = {0};
    if (!extract_json_string(resp, "url", target_url, sizeof(target_url))) {
        return false;
    }
    return strcmp(target_url, "about:blank") == 0;
}

static void clear_chrome_instance(ChromeInstance *inst) {
    memset(inst, 0, sizeof(*inst));
    inst->pid = -1;
    inst->xvfb_pid = -1;
    inst->to_fd = -1;
    inst->from_fd = -1;
}

static bool chrome_alive(ChromeInstance *inst) {
    if (inst->pid <= 0) return false;
    if (waitpid(inst->pid, NULL, WNOHANG) == 0) return true;
    inst->pid = -1;
    return false;
}

static void destroy_chrome_instance(ChromeInstance *inst) {
    if (!inst) return;
    if (inst->to_fd >= 0) {
        close(inst->to_fd);
        inst->to_fd = -1;
    }
    if (inst->from_fd >= 0) {
        close(inst->from_fd);
        inst->from_fd = -1;
    }
    if (inst->pid > 0) {
        kill(inst->pid, SIGKILL);
        waitpid(inst->pid, NULL, 0);
        inst->pid = -1;
    }
    if (inst->xvfb_pid > 0) {
        kill(inst->xvfb_pid, SIGKILL);
        waitpid(inst->xvfb_pid, NULL, 0);
        inst->xvfb_pid = -1;
    }
    inst->ready = false;
    inst->preattached_ready = false;
    inst->preattached_target_id[0] = '\0';
    inst->preattached_session_id[0] = '\0';
}

static void reap_zombies(ChromeInstance *chrome, pid_t *proxy_pid) {
    int saved_errno = errno;
    pid_t reaped;
    while ((reaped = waitpid(-1, NULL, WNOHANG)) > 0) {
        if (chrome) {
            if (reaped == chrome->pid) chrome->pid = -1;
            if (reaped == chrome->xvfb_pid) chrome->xvfb_pid = -1;
        }
        if (proxy_pid && reaped == *proxy_pid) {
            *proxy_pid = -1;
        }
    }
    errno = saved_errno;
}

static bool run_xprop_cmd(char *const argv[]) {
    pid_t pid = fork();
    if (pid == 0) {
        setenv("DISPLAY", ":99", 1);
        int devnull = open("/dev/null", O_RDWR);
        if (devnull >= 0) {
            (void)dup2(devnull, 0);
            (void)dup2(devnull, 1);
            (void)dup2(devnull, 2);
            if (devnull > 2) close(devnull);
        }
        execv(argv[0], argv);
        _exit(127);
    }
    if (pid < 0) return false;
    int status = 0;
    while (waitpid(pid, &status, 0) < 0) {
        if (errno != EINTR) return false;
    }
    return WIFEXITED(status) && WEXITSTATUS(status) == 0;
}

static void configure_xvfb_workarea(void) {
    if (access("/usr/bin/xprop", X_OK) != 0) {
        fprintf(stderr, "belljar-init: /usr/bin/xprop not found; skipping EWMH _NET_WORKAREA setup\n");
        return;
    }
    char *const supported_argv[] = {
        (char *)"/usr/bin/xprop",
        (char *)"-display",
        (char *)":99",
        (char *)"-root",
        (char *)"-f",
        (char *)"_NET_SUPPORTED",
        (char *)"32a",
        (char *)"-set",
        (char *)"_NET_SUPPORTED",
        (char *)"_NET_WORKAREA",
        NULL,
    };
    if (!run_xprop_cmd(supported_argv)) {
        fprintf(stderr, "belljar-init: xprop failed to set _NET_SUPPORTED on DISPLAY=:99\n");
        return;
    }
    char *const workarea_argv[] = {
        (char *)"/usr/bin/xprop",
        (char *)"-display",
        (char *)":99",
        (char *)"-root",
        (char *)"-f",
        (char *)"_NET_WORKAREA",
        (char *)"32c",
        (char *)"-set",
        (char *)"_NET_WORKAREA",
        (char *)"0,27,1440,873",
        NULL,
    };
    if (!run_xprop_cmd(workarea_argv)) {
        fprintf(stderr, "belljar-init: xprop failed to set _NET_WORKAREA on DISPLAY=:99\n");
    }
}

static bool setup_webrtc_preferences(
    unsigned int browser_uid,
    unsigned int browser_gid,
    const char **err_out
) {
    const char *profile_dir = "/tmp/belljar-profile";
    const char *default_dir = "/tmp/belljar-profile/Default";
    const char *prefs_path = "/tmp/belljar-profile/Default/Preferences";
    const char *webrtc_prefs = "{\"webrtc\":{\"ip_handling_policy\":\"disable_non_proxied_udp\"}}";

    if (mkdir(profile_dir, 0700) != 0 && errno != EEXIST) {
        fprintf(stderr, "belljar-init: mkdir(%s) failed: errno=%d\n", profile_dir, errno);
        *err_out = "webrtc_prefs_mkdir_failed";
        return false;
    }
    if (mkdir(default_dir, 0700) != 0 && errno != EEXIST) {
        fprintf(stderr, "belljar-init: mkdir(%s) failed: errno=%d\n", default_dir, errno);
        *err_out = "webrtc_prefs_mkdir_failed";
        return false;
    }

    int prefs_fd = open(prefs_path, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
    if (prefs_fd < 0) {
        fprintf(stderr, "belljar-init: open(%s) failed: errno=%d\n", prefs_path, errno);
        *err_out = "webrtc_prefs_open_failed";
        return false;
    }
    if (!write_all(prefs_fd, webrtc_prefs, strlen(webrtc_prefs))) {
        int err = errno;
        (void)close(prefs_fd);
        fprintf(stderr, "belljar-init: write(%s) failed: errno=%d\n", prefs_path, err);
        *err_out = "webrtc_prefs_write_failed";
        return false;
    }
    if (fsync(prefs_fd) != 0) {
        int err = errno;
        (void)close(prefs_fd);
        fprintf(stderr, "belljar-init: fsync(%s) failed: errno=%d\n", prefs_path, err);
        *err_out = "webrtc_prefs_fsync_failed";
        return false;
    }
    if (close(prefs_fd) != 0) {
        fprintf(stderr, "belljar-init: close(%s) failed: errno=%d\n", prefs_path, errno);
        *err_out = "webrtc_prefs_close_failed";
        return false;
    }

    if (geteuid() == 0) {
        if (chown(profile_dir, (uid_t)browser_uid, (gid_t)browser_gid) != 0) {
            fprintf(stderr, "belljar-init: chown(%s) failed: errno=%d\n", profile_dir, errno);
            *err_out = "webrtc_prefs_chown_failed";
            return false;
        }
        if (chown(default_dir, (uid_t)browser_uid, (gid_t)browser_gid) != 0) {
            fprintf(stderr, "belljar-init: chown(%s) failed: errno=%d\n", default_dir, errno);
            *err_out = "webrtc_prefs_chown_failed";
            return false;
        }
        if (chown(prefs_path, (uid_t)browser_uid, (gid_t)browser_gid) != 0) {
            fprintf(stderr, "belljar-init: chown(%s) failed: errno=%d\n", prefs_path, errno);
            *err_out = "webrtc_prefs_chown_failed";
            return false;
        }
    }
    return true;
}

static void launch_chrome_instance(
    ChromeInstance *inst,
    const char *chrome_path,
    unsigned int browser_uid,
    unsigned int browser_gid,
    const char *user_agent_override,
    bool netns_tap_mode,
    int close_listener_fd,
    int close_ctrl_fd
) {
    memset(inst, 0, sizeof(*inst));
    inst->pid = -1;
    inst->xvfb_pid = -1;
    inst->to_fd = -1;
    inst->from_fd = -1;
    inst->ready = false;
    inst->err_msg = "pipe_setup_failed";
    int64_t launch_start = monotonic_ms();
    load_chrome_version(inst->engine_version, sizeof(inst->engine_version));

    bool use_lavapipe = is_gpu_lavapipe_enabled();
    bool use_xvfb = false;
    if (is_xvfb_enabled()) {
        inst->xvfb_pid = start_guest_xvfb();
        if (inst->xvfb_pid > 0) {
            use_xvfb = true;
            configure_xvfb_workarea();
        }
    }

    char clean_ua[384] = {0};
    char ua_arg[512] = {0};
    build_clean_user_agent(user_agent_override, inst->engine_version, clean_ua, sizeof(clean_ua));
    snprintf(ua_arg, sizeof(ua_arg), "--user-agent=%.383s", clean_ua);

    if (!setup_webrtc_preferences(browser_uid, browser_gid, &inst->err_msg)) {
        destroy_chrome_instance(inst);
        return;
    }

    int to_chrome[2] = { -1, -1 };
    int from_chrome[2] = { -1, -1 };
    int exec_err[2] = { -1, -1 };

    if (pipe(to_chrome) != 0 || pipe(from_chrome) != 0 || pipe2(exec_err, O_CLOEXEC) != 0) {
        if (to_chrome[0] >= 0) close(to_chrome[0]);
        if (to_chrome[1] >= 0) close(to_chrome[1]);
        if (from_chrome[0] >= 0) close(from_chrome[0]);
        if (from_chrome[1] >= 0) close(from_chrome[1]);
        if (exec_err[0] >= 0) close(exec_err[0]);
        if (exec_err[1] >= 0) close(exec_err[1]);
        destroy_chrome_instance(inst);
        return;
    }

    pid_t chrome_pid = fork();
    if (chrome_pid == 0) {
        if (close_listener_fd >= 0) close(close_listener_fd);
        if (close_ctrl_fd >= 0) close(close_ctrl_fd);
        close(to_chrome[1]);
        close(from_chrome[0]);
        close(exec_err[0]);

        int in_high = fcntl(to_chrome[0], F_DUPFD_CLOEXEC, 10);
        int out_high = fcntl(from_chrome[1], F_DUPFD_CLOEXEC, 10);
        close(to_chrome[0]);
        close(from_chrome[1]);
        if (in_high < 0 || out_high < 0 || dup2(in_high, 3) < 0 || dup2(out_high, 4) < 0) {
            int err = errno;
            (void)write_all(exec_err[1], &err, sizeof(err));
            _exit(125);
        }
        close(in_high);
        close(out_high);

        if (geteuid() == 0) {
            (void)setgroups(0, NULL);
            if (setgid((gid_t)browser_gid) != 0 || setuid((uid_t)browser_uid) != 0) {
                int err = errno;
                (void)write_all(exec_err[1], &err, sizeof(err));
                _exit(126);
            }
        }
        setenv("HOME", "/tmp/belljar-profile", 1);
        setenv("XDG_CONFIG_HOME", "/tmp/belljar-profile", 1);
        setenv("XDG_CACHE_HOME", "/tmp/belljar-profile", 1);
        if (use_xvfb) {
            setenv("DISPLAY", ":99", 1);
        }

        char *argv[36];
        size_t argc = 0;
        argv[argc++] = (char *)chrome_path;
        if (!use_xvfb) {
            argv[argc++] = (char *)"--headless=new";
            argv[argc++] = (char *)"--screen-info={1440x900 workAreaLeft=0 workAreaTop=25 workAreaRight=0 workAreaBottom=0}";
        }
        argv[argc++] = (char *)"--remote-debugging-pipe";
        argv[argc++] = (char *)"--user-data-dir=/tmp/belljar-profile";
        argv[argc++] = ua_arg;
        argv[argc++] = (char *)"--disable-blink-features=AutomationControlled";
        argv[argc++] = (char *)"--window-size=1440,900";
        argv[argc++] = (char *)"--webrtc-ip-handling-policy=disable_non_proxied_udp";
        if (netns_tap_mode) {
            argv[argc++] = (char *)"--disable-features=DnsOverHttps";
        } else {
            argv[argc++] = (char *)"--proxy-server=http://127.0.0.1:18080";
            argv[argc++] = (char *)"--proxy-bypass-list=<-loopback>";
        }
        argv[argc++] = (char *)"--no-first-run";
        argv[argc++] = (char *)"--no-default-browser-check";
        argv[argc++] = (char *)"--disable-background-networking";
        argv[argc++] = (char *)"--disable-component-update";
        argv[argc++] = (char *)"--disable-domain-reliability";
        argv[argc++] = (char *)"--disable-sync";
        argv[argc++] = (char *)"--metrics-recording-only";
        argv[argc++] = (char *)"--no-pings";
        if (use_lavapipe) {
            argv[argc++] = (char *)"--use-gl=angle";
            argv[argc++] = (char *)"--use-angle=vulkan";
            argv[argc++] = (char *)"--enable-features=Vulkan";
            argv[argc++] = (char *)"--ignore-gpu-blocklist";
        }
        argv[argc++] = (char *)"about:blank";
        argv[argc] = NULL;
        execv(argv[0], argv);
        int err = errno;
        (void)write_all(exec_err[1], &err, sizeof(err));
        _exit(127);
    }

    close(to_chrome[0]);
    close(from_chrome[1]);
    close(exec_err[1]);

    if (chrome_pid < 0) {
        close(to_chrome[1]);
        close(from_chrome[0]);
        close(exec_err[0]);
        inst->err_msg = "chrome_fork_failed";
        return;
    }

    inst->pid = chrome_pid;
    inst->to_fd = to_chrome[1];
    inst->from_fd = from_chrome[0];

    int child_errno = 0;
    ssize_t err_n = read(exec_err[0], &child_errno, sizeof(child_errno));
    close(exec_err[0]);

    if (err_n > 0) {
        inst->err_msg = "chrome_exec_failed";
        destroy_chrome_instance(inst);
        return;
    }

    bool probed = probe_chrome_cdp_ready(
        inst->to_fd,
        inst->from_fd,
        inst->pid,
        0,
        inst->engine_version,
        sizeof(inst->engine_version),
        CHROME_READY_TIMEOUT_MS
    );
    inst->launch_ms = monotonic_ms() - launch_start;
    if (!probed) {
        inst->err_msg = "chrome_cdp_probe_failed";
        destroy_chrome_instance(inst);
        return;
    }

    inst->ready = true;
    inst->err_msg = NULL;
}

static bool is_frame_type(const char *line, const char *type) {
    char found[16] = {0};
    return extract_json_string(line, "type", found, sizeof(found)) && strcmp(found, type) == 0;
}

static int open_maintenance_listener(void) {
    int fd = socket(AF_VSOCK, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) return -1;
    struct sockaddr_vm addr;
    memset(&addr, 0, sizeof(addr));
    addr.svm_family = AF_VSOCK;
    addr.svm_cid = VMADDR_CID_ANY;
    addr.svm_port = VSOCK_MAINTENANCE_PORT;
    if (bind(fd, (const struct sockaddr *)&addr, sizeof(addr)) != 0 || listen(fd, 4) != 0) {
        close(fd);
        return -1;
    }
    return fd;
}

/* One maintenance request per connection, bounded by MAINTENANCE_READ_TIMEOUT_MS so a stalled host never wedges PID 1. */
static void serve_maintenance(int maintenance) {
    int conn = accept4(maintenance, NULL, NULL, SOCK_CLOEXEC);
    if (conn < 0) return;
    struct timeval timeout = { .tv_sec = 0, .tv_usec = MAINTENANCE_READ_TIMEOUT_MS * 1000 };
    char line[256];
    if (setsockopt(conn, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout)) == 0 &&
        read_line_raw(conn, line, sizeof(line)) && is_frame_type(line, "DROP_CACHES")) {
        int fd = open("/proc/sys/vm/drop_caches", O_WRONLY | O_CLOEXEC);
        bool ok = fd >= 0 && write_cstr(fd, "3\n");
        if (fd >= 0) close(fd);
        (void)write_cstr(
            conn, ok ? "{\"type\":\"CACHES_DROPPED\",\"ok\":true}\n" : "{\"type\":\"CACHES_DROPPED\",\"ok\":false}\n"
        );
    }
    close(conn);
}

/*
 * PREWARM: an UNBOUND pool VM restored from the shared base snapshot reseeds its CRNG, sets its clock, and
 * launches Chrome on about:blank with egress sealed (no loopback proxy until BIND). Chrome is never launched
 * without a proven reseed, so no two pool VMs run Chrome on the template's RNG state.
 */
static bool handle_prewarm(
    int ctrl,
    const char *line,
    bool refuse,
    ChromeInstance *chrome,
    int *forks_consumed,
    const char *chrome_path,
    unsigned int browser_uid,
    unsigned int browser_gid,
    int listener
) {
    char entropy_hex[128] = {0};
    char user_agent[256] = {0};
    long host_time_ms = 0;
    extract_json_string(line, "entropyHex", entropy_hex, sizeof(entropy_hex));
    extract_json_string(line, "userAgent", user_agent, sizeof(user_agent));
    extract_json_int(line, "hostTimeMs", &host_time_ms);

    int forks = count_kernel_vmfork_reseeds();
    bool reseeded = mix_host_entropy_and_reseed(entropy_hex) || forks > *forks_consumed;
    *forks_consumed = forks;
    long long skew_ms = 0;
    bool clock_synced = sync_guest_clock(host_time_ms, &skew_ms);
    const char *error = "";
    if (refuse) {
        error = "prewarm_refused";
    } else if (chrome->pid > 0) {
        error = "chrome_predates_reseed";
    } else if (!reseeded) {
        error = "crng_reseed_unconfirmed";
    } else {
        launch_chrome_instance(
            chrome, chrome_path, browser_uid, browser_gid, user_agent[0] ? user_agent : NULL, false, listener, ctrl
        );
        if (chrome->ready) {
            (void)preattach_clean_blank_target(chrome);
        } else {
            error = chrome->err_msg ? chrome->err_msg : "chrome_not_ready";
        }
    }
    char frame[512];
    snprintf(
        frame,
        sizeof(frame),
        "{\"type\":\"PREWARMED\",\"protocol\":\"%s\",\"vmgenidForkCount\":%d,\"crngReseeded\":%s,\"chromeReady\":%s,\"preattachedReady\":%s,\"clockSynced\":%s,\"clockSkewMs\":%lld,\"chromeLaunchMs\":%lld,\"preattachMs\":%lld,\"error\":\"%s\"}\n",
        BELLJAR_PROTOCOL,
        forks,
        reseeded ? "true" : "false",
        !refuse && chrome->ready ? "true" : "false",
        !refuse && chrome->preattached_ready ? "true" : "false",
        clock_synced ? "true" : "false",
        skew_ms,
        (long long)chrome->launch_ms,
        (long long)chrome->preattach_ms,
        error
    );
    return write_cstr(ctrl, frame) && error[0] == '\0';
}

int main(void) {
    mount("proc", "/proc", "proc", 0, NULL);
    mount("sysfs", "/sys", "sysfs", 0, NULL);
    mount("devtmpfs", "/dev", "devtmpfs", 0, NULL);
    if (access("/dev/fd", F_OK) != 0) {
        if (symlink("/proc/self/fd", "/dev/fd") != 0) {
            (void)0;
        }
    }
    mkdir("/dev/shm", 01777);
    mount("tmpfs", "/dev/shm", "tmpfs", 0, "size=512m");
    chmod("/dev/shm", 01777);
    mkdir("/tmp", 01777);
    mount("tmpfs", "/tmp", "tmpfs", 0, "size=512m");
    chmod("/tmp", 01777);
    bring_up_loopback();
    signal(SIGPIPE, SIG_IGN);

    bool netns_tap_mode = is_netns_tap_enabled();
    bool netns_tap_ok = !netns_tap_mode;
    if (netns_tap_mode) {
        char guest_ip[64] = {0};
        char gw_ip[64] = {0};
        char mtu_str[32] = {0};
        int mtu = 1280;
        if (cmdline_get_value("belljar.mtu=", mtu_str, sizeof(mtu_str))) {
            long parsed_mtu = strtol(mtu_str, NULL, 10);
            if (parsed_mtu >= 576 && parsed_mtu <= 9000) {
                mtu = (int)parsed_mtu;
            }
        }
        bool has_ips =
            cmdline_get_value("belljar.guest_ip=", guest_ip, sizeof(guest_ip)) &&
            cmdline_get_value("belljar.gw_ip=", gw_ip, sizeof(gw_ip));
        if (has_ips &&
            count_non_loopback_nics() == 1 &&
            access("/sys/class/net/eth0", F_OK) == 0 &&
            configure_netns_tap_eth0(guest_ip, gw_ip, mtu)) {
            netns_tap_ok = true;
        } else {
            fprintf(stderr, "belljar-init: netns_tap initialization failed closed\n");
            netns_tap_ok = false;
        }
    }

    const char *chrome_path = getenv("BELLJAR_CHROME_PATH");
    if (!chrome_path || chrome_path[0] == '\0') {
        chrome_path = "/usr/bin/google-chrome-stable";
    }
    /* Before listening, so the host only connects once the pages a base snapshot captures are warm. */
    if (is_snapshot_capable()) {
        warm_chrome_page_cache(chrome_path);
    }

    int listener = socket(AF_VSOCK, SOCK_STREAM, 0);
    if (listener < 0) return 2;

    struct sockaddr_vm addr;
    memset(&addr, 0, sizeof(addr));
    addr.svm_family = AF_VSOCK;
    addr.svm_cid = VMADDR_CID_ANY;
    addr.svm_port = VSOCK_CONTROL_PORT;

    if (bind(listener, (const struct sockaddr *)&addr, sizeof(addr)) != 0 || listen(listener, 8) != 0) {
        return 3;
    }
    /* Best-effort: without it the host just skips the pre-hibernation cache drop. */
    int maintenance = open_maintenance_listener();

    char chrome_digest[192] = {0};
    load_chrome_digest(chrome_digest, sizeof(chrome_digest));
    unsigned int browser_uid = parse_env_uint("BELLJAR_UID", DEFAULT_BROWSER_UID);
    unsigned int browser_gid = parse_env_uint("BELLJAR_GID", DEFAULT_BROWSER_GID);

    /*
     * Opt-in warm-idle-chrome (BELLJAR_WARM_CHROME=1): pre-launch single-use idle Chrome on about:blank as uid=1000
     * BEFORE accepting BIND while loopback egress proxy is NOT started and host vsock port 5002 stays
     * 100% sealed (preBindAccepted=0) until a valid BIND arrives.
     */
    ChromeInstance prewarmed_chrome;
    clear_chrome_instance(&prewarmed_chrome);
    if (is_warm_chrome_enabled() && (!netns_tap_mode || netns_tap_ok)) {
        launch_chrome_instance(
            &prewarmed_chrome,
            chrome_path,
            browser_uid,
            browser_gid,
            NULL,
            netns_tap_mode,
            listener,
            -1
        );
        if (prewarmed_chrome.ready) {
            (void)preattach_clean_blank_target(&prewarmed_chrome);
        }
    }

    /* Bound Chrome + egress proxy kept alive across a host disconnect (vsock reset on snapshot restore). */
    ChromeInstance live_chrome;
    clear_chrome_instance(&live_chrome);
    pid_t live_proxy_pid = -1;
    bool live_session = false;
    /* VMGenID fork-log lines already seen by a BIND; only a newer line proves this restore reseeded. */
    int forks_consumed = count_kernel_vmfork_reseeds();

    for (;;) {
        reap_zombies(live_session ? &live_chrome : &prewarmed_chrome, &live_proxy_pid);
        if (live_session && !chrome_alive(&live_chrome)) {
            destroy_chrome_instance(&live_chrome);
            if (live_proxy_pid > 0) {
                kill(live_proxy_pid, SIGKILL);
                waitpid(live_proxy_pid, NULL, 0);
            }
            live_proxy_pid = -1;
            live_session = false;
        }
        struct pollfd lpfds[2] = {
            { .fd = listener, .events = POLLIN },
            { .fd = maintenance, .events = POLLIN },
        };
        int lrc = poll(lpfds, 2, 1000);
        if (lrc <= 0) {
            continue;
        }
        if (lpfds[1].revents & POLLIN) serve_maintenance(maintenance);
        if (!(lpfds[0].revents & POLLIN)) continue;
        int ctrl = accept(listener, NULL, NULL);
        if (ctrl < 0) continue;

        bool restored = live_session && chrome_alive(&live_chrome);
        int forks = count_kernel_vmfork_reseeds();
        int nics = count_non_loopback_nics();
        bool warm = is_page_cache_warm();
        char out_frame[2048];
        if (restored) {
            (void)drain_to_frame_boundary(live_chrome.from_fd, true, STALE_DRAIN_TIMEOUT_MS);
            snprintf(
                out_frame,
                sizeof(out_frame),
                "{\"type\":\"GUEST_READY\",\"protocol\":\"%s\",\"state\":\"RESTORED\",\"ready\":true,\"restored\":true,\"chromeReady\":true,\"chromeVersion\":\"%s\",\"chromeDigest\":\"%s\",\"vmgenidForkCount\":%d,\"crngReseeded\":%s,\"nicCount\":%d}\n",
                BELLJAR_PROTOCOL,
                live_chrome.engine_version,
                chrome_digest,
                forks,
                forks > forks_consumed ? "true" : "false",
                nics
            );
        } else {
            snprintf(
                out_frame,
                sizeof(out_frame),
                "{\"type\":\"GUEST_READY\",\"protocol\":\"%s\",\"state\":\"UNBOUND\",\"vmgenidForkCount\":%d,\"crngReseeded\":%s,\"nicCount\":%d,\"chromePageCacheWarm\":%s,\"chromePrewarmed\":%s,\"preattachedReady\":%s,\"prewarmCapable\":true}\n",
                BELLJAR_PROTOCOL,
                forks,
                forks > forks_consumed ? "true" : "false",
                nics,
                warm ? "true" : "false",
                prewarmed_chrome.ready ? "true" : "false",
                prewarmed_chrome.preattached_ready ? "true" : "false"
            );
        }
        if (!write_cstr(ctrl, out_frame)) {
            close(ctrl);
            continue;
        }

        static char line[MAX_LINE_BYTES];
        bool have_bind = false;
        while (read_line_raw(ctrl, line, sizeof(line))) {
            if (!is_frame_type(line, "PREWARM")) {
                have_bind = true;
                break;
            }
            if (!handle_prewarm(
                    ctrl,
                    line,
                    restored || netns_tap_mode,
                    &prewarmed_chrome,
                    &forks_consumed,
                    chrome_path,
                    browser_uid,
                    browser_gid,
                    listener
                )) {
                break;
            }
        }
        if (!have_bind) {
            close(ctrl);
            continue;
        }

        char lease_id[128] = {0};
        char nonce[128] = {0};
        char image_digest[192] = {0};
        char entropy_hex[128] = {0};
        char user_agent_override[256] = {0};
        long generation = 0;
        long host_time_ms = 0;
        bool require_vmgenid = false;

        extract_json_string(line, "leaseId", lease_id, sizeof(lease_id));
        extract_json_string(line, "nonce", nonce, sizeof(nonce));
        extract_json_string(line, "imageDigest", image_digest, sizeof(image_digest));
        extract_json_string(line, "entropyHex", entropy_hex, sizeof(entropy_hex));
        extract_json_string(line, "userAgent", user_agent_override, sizeof(user_agent_override));
        extract_json_int(line, "generation", &generation);
        extract_json_int(line, "hostTimeMs", &host_time_ms);
        extract_json_bool(line, "requireVmgenidReseed", &require_vmgenid);

        forks = count_kernel_vmfork_reseeds();
        nics = count_non_loopback_nics();
        bool crng_reseeded = mix_host_entropy_and_reseed(entropy_hex) || forks > forks_consumed;
        forks_consumed = forks;
        long long clock_skew_ms = 0;
        bool clock_synced = sync_guest_clock(host_time_ms, &clock_skew_ms);
        if (require_vmgenid && !crng_reseeded) {
            write_cstr(
                ctrl,
                "{\"type\":\"ERROR\",\"code\":\"VMGENID_RESEED_REQUIRED\",\"message\":\"CRNG reseed not confirmed (RNDRESEEDCRNG failed and no new VMGenID fork)\"}\n"
            );
            close(ctrl);
            continue;
        }

        if (netns_tap_mode && (!netns_tap_ok || count_non_loopback_nics() != 1 || access("/sys/class/net/eth0", F_OK) != 0)) {
            write_cstr(
                ctrl,
                "{\"type\":\"ERROR\",\"code\":\"NETNS_TAP_FAILED\",\"message\":\"netns_tap eth0 invariant or setup failed\"}\n"
            );
            close(ctrl);
            continue;
        }

        pid_t proxy_pid = (restored || netns_tap_mode) ? -1 : start_loopback_egress_proxy();

        ChromeInstance active_chrome;
        bool used_prewarmed = false;
        if (restored) {
            active_chrome = live_chrome;
            clear_chrome_instance(&live_chrome);
            live_session = false;
            proxy_pid = live_proxy_pid;
            live_proxy_pid = -1;
            if (!probe_chrome_cdp_ready(
                    active_chrome.to_fd,
                    active_chrome.from_fd,
                    active_chrome.pid,
                    RESTORE_PROBE_ID,
                    active_chrome.engine_version,
                    sizeof(active_chrome.engine_version),
                    CHROME_READY_TIMEOUT_MS
                )) {
                /* Never kill the user's live page over a probe: report not-ready and keep it for a retry. */
                active_chrome.err_msg = "restored_chrome_cdp_probe_failed";
                active_chrome.ready = false;
            }
        } else if (prewarmed_chrome.ready && prewarmed_chrome.pid > 0) {
            active_chrome = prewarmed_chrome;
            clear_chrome_instance(&prewarmed_chrome);
            used_prewarmed = true;

            if (active_chrome.preattached_ready) {
                if (!verify_preattached_blank_target(&active_chrome)) {
                    active_chrome.preattached_ready = false;
                    active_chrome.preattached_target_id[0] = '\0';
                    active_chrome.preattached_session_id[0] = '\0';
                    if (!probe_chrome_cdp_ready(
                            active_chrome.to_fd,
                            active_chrome.from_fd,
                            active_chrome.pid,
                            1,
                            active_chrome.engine_version,
                            sizeof(active_chrome.engine_version),
                            CHROME_READY_TIMEOUT_MS
                        )) {
                        active_chrome.err_msg = "warm_chrome_cdp_probe_failed";
                        destroy_chrome_instance(&active_chrome);
                    }
                }
            } else if (!probe_chrome_cdp_ready(
                    active_chrome.to_fd,
                    active_chrome.from_fd,
                    active_chrome.pid,
                    1,
                    active_chrome.engine_version,
                    sizeof(active_chrome.engine_version),
                    CHROME_READY_TIMEOUT_MS
                )) {
                active_chrome.err_msg = "warm_chrome_cdp_probe_failed";
                destroy_chrome_instance(&active_chrome);
            }
        } else {
            launch_chrome_instance(
                &active_chrome,
                chrome_path,
                browser_uid,
                browser_gid,
                user_agent_override[0] != '\0' ? user_agent_override : NULL,
                netns_tap_mode,
                listener,
                ctrl
            );
        }

        if (!active_chrome.ready) {
            bool keep_live = restored && chrome_alive(&active_chrome);
            if (!keep_live) destroy_chrome_instance(&active_chrome);
            snprintf(
                out_frame,
                sizeof(out_frame),
                "{\"type\":\"BOUND\",\"protocol\":\"%s\",\"leaseId\":\"%s\",\"generation\":%ld,\"nonce\":\"%s\",\"imageDigest\":\"%s\",\"engineDigest\":\"%s\",\"engineVersion\":\"%s\",\"runtimeInstanceId\":\"guest-%d\",\"vmgenidForkCount\":%d,\"crngReseeded\":%s,\"nicCount\":%d,\"clockSynced\":%s,\"clockSkewMs\":%lld,\"chromeReady\":false,\"chromePrewarmed\":%s,\"restored\":%s,\"error\":\"%s\"}\n",
                BELLJAR_PROTOCOL,
                lease_id,
                generation,
                nonce,
                image_digest,
                chrome_digest,
                active_chrome.engine_version,
                (int)(active_chrome.pid > 0 ? active_chrome.pid : 0),
                forks,
                crng_reseeded ? "true" : "false",
                nics,
                clock_synced ? "true" : "false",
                clock_skew_ms,
                used_prewarmed ? "true" : "false",
                restored ? "true" : "false",
                active_chrome.err_msg ? active_chrome.err_msg : "chrome_not_ready"
            );
            (void)write_cstr(ctrl, out_frame);
            if (keep_live) {
                live_chrome = active_chrome;
                live_proxy_pid = proxy_pid;
                live_session = true;
            } else if (proxy_pid > 0) {
                kill(proxy_pid, SIGKILL);
                waitpid(proxy_pid, NULL, 0);
            }
            close(ctrl);
            continue;
        }

        if (active_chrome.preattached_ready &&
            active_chrome.preattached_target_id[0] != '\0' &&
            active_chrome.preattached_session_id[0] != '\0') {
            snprintf(
                out_frame,
                sizeof(out_frame),
                "{\"type\":\"BOUND\",\"protocol\":\"%s\",\"leaseId\":\"%s\",\"generation\":%ld,\"nonce\":\"%s\",\"imageDigest\":\"%s\",\"engineDigest\":\"%s\",\"engineVersion\":\"%s\",\"runtimeInstanceId\":\"guest-%d\",\"vmgenidForkCount\":%d,\"crngReseeded\":%s,\"nicCount\":%d,\"clockSynced\":%s,\"clockSkewMs\":%lld,\"chromeLaunchMs\":%lld,\"chromeReady\":true,\"chromePrewarmed\":%s,\"chromePid\":%d,\"preattachedTargetId\":\"%s\",\"preattachedSessionId\":\"%s\"}\n",
                BELLJAR_PROTOCOL,
                lease_id,
                generation,
                nonce,
                image_digest,
                chrome_digest,
                active_chrome.engine_version,
                (int)active_chrome.pid,
                forks,
                crng_reseeded ? "true" : "false",
                nics,
                clock_synced ? "true" : "false",
                clock_skew_ms,
                (long long)active_chrome.launch_ms,
                used_prewarmed ? "true" : "false",
                (int)active_chrome.pid,
                active_chrome.preattached_target_id,
                active_chrome.preattached_session_id
            );
        } else {
            snprintf(
                out_frame,
                sizeof(out_frame),
                "{\"type\":\"BOUND\",\"protocol\":\"%s\",\"leaseId\":\"%s\",\"generation\":%ld,\"nonce\":\"%s\",\"imageDigest\":\"%s\",\"engineDigest\":\"%s\",\"engineVersion\":\"%s\",\"runtimeInstanceId\":\"guest-%d\",\"vmgenidForkCount\":%d,\"crngReseeded\":%s,\"nicCount\":%d,\"clockSynced\":%s,\"clockSkewMs\":%lld,\"chromeLaunchMs\":%lld,\"chromeReady\":true,\"chromePrewarmed\":%s,\"chromePid\":%d,\"restored\":%s}\n",
                BELLJAR_PROTOCOL,
                lease_id,
                generation,
                nonce,
                image_digest,
                chrome_digest,
                active_chrome.engine_version,
                (int)active_chrome.pid,
                forks,
                crng_reseeded ? "true" : "false",
                nics,
                clock_synced ? "true" : "false",
                clock_skew_ms,
                (long long)active_chrome.launch_ms,
                used_prewarmed ? "true" : "false",
                (int)active_chrome.pid,
                restored ? "true" : "false"
            );
        }

        bool host_gone = true;
        bool host_mid_frame = false;
        if (write_cstr(ctrl, out_frame)) {
            host_gone = false;
            struct pollfd pfds[3] = {
                { .fd = ctrl, .events = POLLIN },
                { .fd = active_chrome.from_fd, .events = POLLIN },
                { .fd = maintenance, .events = POLLIN },
            };
            char cbuf[8192];
            for (;;) {
                int rc = poll(pfds, 3, 1000);
                if (rc < 0) {
                    if (errno == EINTR) continue;
                    break;
                }
                if (rc == 0) {
                    reap_zombies(&active_chrome, &proxy_pid);
                    if (active_chrome.pid <= 0) break;
                    continue;
                }
                if (pfds[2].revents & POLLIN) serve_maintenance(maintenance);
                if (pfds[0].revents & POLLIN) {
                    ssize_t n = read(ctrl, cbuf, sizeof(cbuf));
                    if (n <= 0) {
                        host_gone = true;
                        break;
                    }
                    if (!forward_host_bytes(active_chrome.to_fd, cbuf, (size_t)n, &host_mid_frame)) break;
                }
                if (pfds[1].revents & POLLIN) {
                    ssize_t n = read(active_chrome.from_fd, cbuf, sizeof(cbuf));
                    if (n <= 0) break;
                    for (ssize_t i = 0; i < n; i++) {
                        if (cbuf[i] == '\0') cbuf[i] = '\n';
                    }
                    if (!write_all(ctrl, cbuf, (size_t)n)) {
                        host_gone = true;
                        break;
                    }
                }
                if (pfds[0].revents & (POLLERR | POLLHUP)) {
                    host_gone = true;
                    break;
                }
                if (pfds[1].revents & (POLLERR | POLLHUP)) break;
            }
        }
        close(ctrl);

        /* Host vanished but Chrome lives: a vsock reset (snapshot restore). Keep everything for reconnect. */
        if (host_gone && chrome_alive(&active_chrome) &&
            terminate_partial_host_frame(active_chrome.to_fd, &host_mid_frame)) {
            live_chrome = active_chrome;
            live_proxy_pid = proxy_pid;
            live_session = true;
            continue;
        }

        destroy_chrome_instance(&active_chrome);

        if (proxy_pid > 0) {
            kill(proxy_pid, SIGKILL);
            waitpid(proxy_pid, NULL, 0);
            proxy_pid = -1;
        }
        reap_zombies(&active_chrome, &proxy_pid);
    }
    return 0;
}
