#ifndef BELLJAR_INIT_JSON_H
#define BELLJAR_INIT_JSON_H

#include <ctype.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>

static inline const char *init_skip_ws(const char *p) {
    while (*p && isspace((unsigned char)*p)) p++;
    return p;
}

/*
 * Locates the start of the JSON value for `key`, tolerating optional ASCII whitespace
 * around `:` (e.g. `"leaseId": "abc"` as well as `"leaseId":"abc"`).
 */
static const char *find_json_value(const char *json, const char *key) {
    if (!json || !key) return NULL;
    size_t key_len = strlen(key);
    const char *p = json;

    while (*p) {
        if (*p != '"') {
            p++;
            continue;
        }
        const char *str_start = p + 1;
        const char *q = str_start;
        bool escaped = false;
        while (*q) {
            if (escaped) {
                escaped = false;
            } else if (*q == '\\') {
                escaped = true;
            } else if (*q == '"') {
                break;
            }
            q++;
        }
        if (*q != '"') return NULL;

        size_t tok_len = (size_t)(q - str_start);
        const char *after = init_skip_ws(q + 1);
        if (tok_len == key_len && memcmp(str_start, key, key_len) == 0 && *after == ':') {
            return init_skip_ws(after + 1);
        }
        p = q + 1;
    }
    return NULL;
}

static bool extract_json_string(const char *json, const char *key, char *out, size_t out_len) {
    if (!out || out_len == 0) return false;
    const char *p = find_json_value(json, key);
    if (!p || *p != '"') return false;
    p++;
    size_t i = 0;
    while (*p && *p != '"' && i + 1 < out_len) {
        if (*p == '\\' && *(p + 1)) p++;
        out[i++] = *p++;
    }
    out[i] = '\0';
    return *p == '"';
}

static bool extract_json_int(const char *json, const char *key, long *out) {
    if (!out) return false;
    const char *p = find_json_value(json, key);
    if (!p) return false;
    char *end = NULL;
    long v = strtol(p, &end, 10);
    if (end == p) return false;
    *out = v;
    return true;
}

static bool extract_json_bool(const char *json, const char *key, bool *out) {
    if (!out) return false;
    const char *p = find_json_value(json, key);
    if (!p) return false;
    if (strncmp(p, "true", 4) == 0) {
        char next = p[4];
        if (next == '\0' || next == ',' || next == '}' || next == ']' || isspace((unsigned char)next)) {
            *out = true;
            return true;
        }
    }
    if (strncmp(p, "false", 5) == 0) {
        char next = p[5];
        if (next == '\0' || next == ',' || next == '}' || next == ']' || isspace((unsigned char)next)) {
            *out = false;
            return true;
        }
    }
    return false;
}

#endif /* BELLJAR_INIT_JSON_H */
