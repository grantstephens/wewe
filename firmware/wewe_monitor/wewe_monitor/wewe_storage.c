#include "wewe_storage.h"

#include <stdio.h>
#include <string.h>

#include "esp_log.h"
#include "esp_random.h"
#include "mbedtls/sha256.h"
#include "nvs.h"
#include "nvs_flash.h"

static const char *TAG = "wewe_storage";
static const char *NVS_NAMESPACE = "wewe";
static const char *KEY_SECRET = "secret";
/* Written by firmware from before the secret. */
static const char *KEY_OLD_ROOM_ID = "room_id";

/* A phone has a new device id each time it pairs, so this is pairings, not phones. */
#define MAX_AUTHORIZED 32

static void ensure_nvs_init(void) {
    static bool done = false;
    if (done) {
        return;
    }
    /* ESPHome's wifi: component already initializes NVS for its own
     * credential storage; this call is idempotent (a no-op if already
     * initialized) so it's cheap defensive practice, not a real second
     * init. */
    esp_err_t err = nvs_flash_init();
    if (err == ESP_ERR_NVS_NO_FREE_PAGES || err == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        nvs_flash_erase();
        err = nvs_flash_init();
    }
    done = true;
}

/* out must hold 2 * len + 1 bytes. */
static void to_hex(const uint8_t *bytes, size_t len, char *out) {
    for (size_t i = 0; i < len; i++) {
        snprintf(out + i * 2, 3, "%02x", bytes[i]);
    }
}

static int derive_room_id(wewe_identity_t *identity) {
    uint8_t digest[32];
    if (mbedtls_sha256((const unsigned char *)identity->secret, WEWE_SECRET_HEX_LEN, digest, 0) != 0) {
        return -1;
    }
    char hex[sizeof(digest) * 2 + 1];
    to_hex(digest, sizeof(digest), hex);
    snprintf(identity->room_id, sizeof(identity->room_id), "s%.*s", WEWE_ID_HEX_LEN - 1, hex);
    return 0;
}

static esp_err_t erase_if_present(nvs_handle_t handle, const char *key) {
    esp_err_t err = nvs_erase_key(handle, key);
    return err == ESP_ERR_NVS_NOT_FOUND ? ESP_OK : err;
}

static esp_err_t create_secret(nvs_handle_t handle, char *out) {
    uint8_t bytes[WEWE_SECRET_HEX_LEN / 2];
    esp_fill_random(bytes, sizeof(bytes));
    to_hex(bytes, sizeof(bytes), out);

    /* Before the secret is stored, so that a failure or losing power here just
     * repeats this on the next boot, and no old listener stays authorized. */
    esp_err_t err = erase_if_present(handle, KEY_OLD_ROOM_ID);
    for (int i = 0; i < MAX_AUTHORIZED && err == ESP_OK; i++) {
        char key[8];
        snprintf(key, sizeof(key), "auth%d", i);
        err = erase_if_present(handle, key);
    }
    if (err == ESP_OK) {
        err = nvs_set_str(handle, KEY_SECRET, out);
    }
    return err == ESP_OK ? nvs_commit(handle) : err;
}

int wewe_storage_get_or_create_identity(wewe_identity_t *out) {
    ensure_nvs_init();

    nvs_handle_t handle;
    if (nvs_open(NVS_NAMESPACE, NVS_READWRITE, &handle) != ESP_OK) {
        ESP_LOGE(TAG, "nvs_open failed");
        return -1;
    }

    size_t len = sizeof(out->secret);
    esp_err_t err = nvs_get_str(handle, KEY_SECRET, out->secret, &len);
    /* Only when there is none: replacing one that failed to read would unpair every phone. */
    if (err == ESP_ERR_NVS_NOT_FOUND) {
        err = create_secret(handle, out->secret);
        if (err == ESP_OK) {
            ESP_LOGI(TAG, "New Monitor identity: phones paired with older firmware must pair again");
        }
    }
    nvs_close(handle);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "Reading or storing the Monitor secret failed: %d", err);
        return -1;
    }
    return derive_room_id(out);
}

bool wewe_storage_is_listener_authorized(const char *device_id) {
    if (device_id == NULL) {
        return false;
    }
    ensure_nvs_init();

    nvs_handle_t handle;
    if (nvs_open(NVS_NAMESPACE, NVS_READONLY, &handle) != ESP_OK) {
        return false;
    }

    char buf[WEWE_ID_HEX_LEN + 1];
    bool found = false;
    for (int i = 0; i < MAX_AUTHORIZED; i++) {
        char key[8];
        snprintf(key, sizeof(key), "auth%d", i);
        size_t len = sizeof(buf);
        if (nvs_get_str(handle, key, buf, &len) == ESP_OK && strcmp(buf, device_id) == 0) {
            found = true;
            break;
        }
    }
    nvs_close(handle);
    return found;
}

int wewe_storage_authorize_listener(const char *device_id) {
    if (device_id == NULL) {
        return -1;
    }
    ensure_nvs_init();

    nvs_handle_t handle;
    if (nvs_open(NVS_NAMESPACE, NVS_READWRITE, &handle) != ESP_OK) {
        return -1;
    }

    char buf[WEWE_ID_HEX_LEN + 1];
    int free_slot = -1;
    for (int i = 0; i < MAX_AUTHORIZED; i++) {
        char key[8];
        snprintf(key, sizeof(key), "auth%d", i);
        size_t len = sizeof(buf);
        esp_err_t err = nvs_get_str(handle, key, buf, &len);
        if (err == ESP_OK) {
            if (strcmp(buf, device_id) == 0) {
                nvs_close(handle);
                return 0; /* already authorized */
            }
        } else if (free_slot < 0) {
            free_slot = i;
        }
    }
    if (free_slot < 0) {
        /* No LRU eviction: MAX_AUTHORIZED comfortably exceeds how often any
         * realistic household pairs; revisit if that assumption ever breaks. */
        ESP_LOGW(TAG, "Authorized-listener list full, refusing new entry");
        nvs_close(handle);
        return -1;
    }

    char key[8];
    snprintf(key, sizeof(key), "auth%d", free_slot);
    esp_err_t err = nvs_set_str(handle, key, device_id);
    if (err == ESP_OK) {
        nvs_commit(handle);
    }
    nvs_close(handle);
    return err == ESP_OK ? 0 : -1;
}
