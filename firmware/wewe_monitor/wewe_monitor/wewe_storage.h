#pragma once

#include <stdbool.h>
#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

/*
 * NVS-backed persistence, mirroring src/domain/deviceId.ts's
 * getOrCreateMonitorSecret and the Store.isListenerAuthorized/
 * authorizeListener pair this project's phone app already has (see
 * docs/superpowers/specs/2026-09-24-multi-listener-invite-gated-pairing-design.md).
 * Room id and device ids are 32 chars: 's' and 31 hex digits when derived from
 * a secret ("Proven ids" in signal-server/README.md), plain hex from older phones.
 */

#define WEWE_ID_HEX_LEN 32 /* not including the null terminator */
#define WEWE_SECRET_HEX_LEN 64 /* not including the null terminator */

/* Whoever has `secret` can be this Monitor: it goes to the relay only, never to a log or a peer. */
typedef struct {
    char secret[WEWE_SECRET_HEX_LEN + 1];
    char room_id[WEWE_ID_HEX_LEN + 1];
} wewe_identity_t;

/*
 * Generates and persists the secret on first call. Call only once WiFi is up:
 * the hardware random number generator is not truly random until the radio runs.
 *
 * Firmware from before the secret let anyone who knew the room id join as this
 * Monitor, and so collect its listeners' ids, so the first call also forgets
 * every authorized listener. The room is new, so they pair again regardless.
 */
int wewe_storage_get_or_create_identity(wewe_identity_t *out);

bool wewe_storage_is_listener_authorized(const char *device_id);

/* No-ops (returns 0) if device_id is already authorized or the authorized-list is full. */
int wewe_storage_authorize_listener(const char *device_id);

#ifdef __cplusplus
}
#endif
