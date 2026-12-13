/**
 * slaprf_ble_link: NimBLE peripheral + byte-stream transport for the SlapRF Bluetooth Hub image.
 * See include/slaprf_ble_link.h and docs/ble-hub-protocol.md.
 */
#include "slaprf_ble_link.h"

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/stream_buffer.h"
#include "freertos/task.h"
#include "host/ble_hs.h"
#include "host/util/util.h"
#include "nimble/nimble_port.h"
#include "nimble/nimble_port_freertos.h"
#include "services/gap/ble_svc_gap.h"
#include "services/gatt/ble_svc_gatt.h"

static const char *TAG = "slaprf_ble";

#define CTRL_RING_BYTES   2048  // Reliable byte stream for SLAPRF02, STATUS?, BOOTLOG?, and @ok replies
#define TELEM_RING_BYTES  1024  // Record-atomic real-time telemetry ring (~100-150 ms cap, head-drop)
#define TELEM_MAX_RECORD  256   // Largest atomic telemetry record ([0x1E][len][0xC5 ...] <= 252 B)
#define RX_BUFFER_BYTES   512
#define MAX_NOTIFY_BYTES  244 // ATT MTU 247 - 3
#define MIN_NOTIFY_BYTES  20  // Default ATT MTU 23 - 3
#define PHASE_SAMPLES     48
#define SYNC_EVAL_CALLS   5   // Evaluate the phase every 5 superframes (100 ms at 20 ms)

/* Preferred connection intervals in 1.25 ms units when central leaves us > 25 ms:
 * 1) {16, 16} (20.0 ms): exact harmonic of the 50 Hz (20 ms) sweep period on Linux/Windows.
 * 2) {12, 12} (15.0 ms): Apple CoreBluetooth Accessory Design Guidelines Sec. 41.6 explicit
 *    15 ms low-latency exception (macOS & iOS reject {16, 16} because max - min < 15 ms).
 * 3) {12, 24} (15..30 ms): general Apple max - min >= 15 ms fallback. */
static const struct {
    uint16_t min_itvl;
    uint16_t max_itvl;
} k_itvl_pref[] = {{16, 16}, {12, 12}, {12, 24}};

/* 5d1a0001-5a7e-4c0b-9e5f-534c41505246 (little-endian byte order for NimBLE). */
static const ble_uuid128_t s_svc_uuid = BLE_UUID128_INIT(0x46, 0x52, 0x50, 0x41, 0x4c, 0x53, 0x5f, 0x9e, 0x0b, 0x4c,
                                                         0x7e, 0x5a, 0x01, 0x00, 0x1a, 0x5d);
static const ble_uuid128_t s_rx_uuid = BLE_UUID128_INIT(0x46, 0x52, 0x50, 0x41, 0x4c, 0x53, 0x5f, 0x9e, 0x0b, 0x4c,
                                                        0x7e, 0x5a, 0x02, 0x00, 0x1a, 0x5d);
static const ble_uuid128_t s_tx_uuid = BLE_UUID128_INIT(0x46, 0x52, 0x50, 0x41, 0x4c, 0x53, 0x5f, 0x9e, 0x0b, 0x4c,
                                                        0x7e, 0x5a, 0x03, 0x00, 0x1a, 0x5d);

static uint16_t s_tx_handle;
static uint8_t s_own_addr_type;
static volatile uint16_t s_conn = BLE_HS_CONN_HANDLE_NONE;
static volatile int64_t s_conn_since_us;
static volatile bool s_subscribed;
static volatile uint16_t s_mtu = 23;
static volatile uint8_t s_phy = 1;
static volatile uint32_t s_itvl_us;
static volatile int8_t s_rssi;
static uint8_t s_itvl_try; // Index into k_itvl_pref of the last request
static int64_t s_itvl_req_us;

typedef struct {
    uint8_t *buf;
    size_t   cap;
    size_t   head;
    size_t   tail;
    size_t   used;
} byte_ring_t;

static byte_ring_t s_ctrl_ring;
static byte_ring_t s_telem_ring;
static size_t s_ctrl_msg_rem; // Bytes of the active control message that must drain before telemetry interleaves
static StreamBufferHandle_t s_rx_sb;
static SemaphoreHandle_t s_tx_mutex;
static SemaphoreHandle_t s_tx_wake;
static slaprf_ble_rx_cb_t s_on_rx;
static slaprf_ble_event_cb_t s_on_event;

static char s_name[30];
static uint8_t s_mfg[13];
static volatile bool s_adv_paired;
static volatile bool s_synced;

static volatile uint32_t s_tx_notifies, s_tx_bytes, s_tx_drops, s_rx_writes, s_connects;

/* ---- Connection-event phase estimation --------------------------------------------------------- */

static portMUX_TYPE s_ph_mux = portMUX_INITIALIZER_UNLOCKED;
static int64_t s_nocp_ring[32];
static volatile uint8_t s_nocp_head, s_nocp_tail;
static volatile uint32_t s_nocp_events;
static volatile int64_t s_last_nocp_us;
static volatile int64_t s_reacquire_until_us;
static int32_t s_phase_buf[PHASE_SAMPLES];
static int s_phase_n;
static int s_sync_calls;
static volatile bool s_sync_enabled = true;
static volatile bool s_sync_locked;
static volatile int32_t s_phase_us = -1;

static void reset_phase_window(int64_t reacquire_for_us) {
    const int64_t now = esp_timer_get_time();
    portENTER_CRITICAL_SAFE(&s_ph_mux);
    s_nocp_head = 0;
    s_nocp_tail = 0;
    s_last_nocp_us = now;
    portEXIT_CRITICAL_SAFE(&s_ph_mux);
    s_phase_n = 0;
    s_sync_calls = 0;
    s_sync_locked = false;
    if (reacquire_for_us > 0) {
        s_reacquire_until_us = now + reacquire_for_us;
    }
}

/**
 * Every HCI event the controller hands to the NimBLE host passes through here (linker --wrap).
 * "Number Of Completed Packets" (0x13) is reported right after the connection event in which our
 * notification was acknowledged, so its timestamp marks the end of a connection event.
 */
int __real_ble_transport_to_hs_evt_impl(void *buf);
int __wrap_ble_transport_to_hs_evt_impl(void *buf) {
    const uint8_t *ev = (const uint8_t *)buf;
    if (ev != NULL && ev[0] == 0x13) {
        const int64_t now = esp_timer_get_time();
        portENTER_CRITICAL_SAFE(&s_ph_mux);
        const uint8_t next = (uint8_t)((s_nocp_head + 1) % 32);
        if (next != s_nocp_tail) {
            s_nocp_ring[s_nocp_head] = now;
            s_nocp_head = next;
        }
        s_last_nocp_us = now;
        s_nocp_events++;
        portEXIT_CRITICAL_SAFE(&s_ph_mux);
    }
    return __real_ble_transport_to_hs_evt_impl(buf);
}

bool slaprf_ble_needs_radio_free(void) {
    if (!slaprf_ble_connected()) {
        return false;
    }
    if (!slaprf_ble_ready()) {
        // Keep 2.4 GHz uninterrupted only during initial GATT service discovery, MTU exchange, and
        // CCCD subscribe (< 1.5 s). Once subscribed, never blank 5.8 GHz sweeps: every 10 ms period
        // already leaves ~4.4 ms on 2.4 GHz for BLE packets and phase measurement.
        return slaprf_ble_connected_us() < 1500000LL;
    }
    return false;
}

static int32_t wrap_signed(int32_t v, int32_t period) {
    v %= period;
    if (v > period / 2) v -= period;
    if (v < -period / 2) v += period;
    return v;
}

static int cmp_i32(const void *a, const void *b) {
    const int32_t x = *(const int32_t *)a, y = *(const int32_t *)b;
    return (x > y) - (x < y);
}

int32_t slaprf_ble_sync_adjust_us(int64_t superframe_start_us, uint32_t sweep_interval_us, uint32_t target_phase_us) {
    const int32_t period = (int32_t)sweep_interval_us;
    // Move new completed-packet timestamps into phase samples relative to this superframe's grid.
    for (;;) {
        int64_t t;
        portENTER_CRITICAL(&s_ph_mux);
        if (s_nocp_tail == s_nocp_head) {
            portEXIT_CRITICAL(&s_ph_mux);
            break;
        }
        t = s_nocp_ring[s_nocp_tail];
        s_nocp_tail = (uint8_t)((s_nocp_tail + 1) % 32);
        portEXIT_CRITICAL(&s_ph_mux);
        int64_t r = (t - superframe_start_us) % period;
        if (r < 0) r += period;
        if (s_phase_n < PHASE_SAMPLES) {
            s_phase_buf[s_phase_n++] = (int32_t)r;
        }
    }

    if (++s_sync_calls < SYNC_EVAL_CALLS) {
        return 0;
    }
    s_sync_calls = 0;

    const uint32_t itvl = s_itvl_us;
    // Only phase-lock when the connection interval is an exact multiple of the 10 ms sweep period
    // (10, 20, 30 ms). Non-multiples such as 15 ms alternate phase by +5 ms each event (antipodal
    // mod 10 ms), so keeping a rock-steady 10 ms sweep grid without shifting avoids oscillation.
    const bool aligned_itvl = itvl != 0 && (itvl % sweep_interval_us) == 0;
    if (s_conn == BLE_HS_CONN_HANDLE_NONE || !aligned_itvl || s_phase_n < 4) {
        if (s_conn == BLE_HS_CONN_HANDLE_NONE || !aligned_itvl) {
            s_phase_n = 0;
            s_sync_locked = false;
            if (s_conn == BLE_HS_CONN_HANDLE_NONE || !aligned_itvl) s_phase_us = -1;
        }
        return 0;
    }

    // Circular mean of the samples, then the low envelope (10th percentile) around it: completed
    // packet events can only arrive late (host scheduling), never early.
    float sx = 0, sy = 0;
    for (int i = 0; i < s_phase_n; i++) {
        const float a = 2.0f * (float)M_PI * (float)s_phase_buf[i] / (float)period;
        sx += cosf(a);
        sy += sinf(a);
    }
    float mean_a = atan2f(sy, sx);
    if (mean_a < 0) mean_a += 2.0f * (float)M_PI;
    const int32_t mean = (int32_t)(mean_a * (float)period / (2.0f * (float)M_PI));
    for (int i = 0; i < s_phase_n; i++) {
        s_phase_buf[i] = wrap_signed(s_phase_buf[i] - mean, period);
    }
    qsort(s_phase_buf, (size_t)s_phase_n, sizeof(int32_t), cmp_i32);
    const int32_t lo = s_phase_buf[s_phase_n / 10];
    int32_t phase = (mean + lo) % period;
    if (phase < 0) phase += period;
    s_phase_us = phase;
    s_phase_n = 0;

    if (!s_sync_enabled) {
        s_sync_locked = false;
        return 0;
    }
    // Positive error: the connection event ends later than the target, so start sweeps later.
    const int32_t err = wrap_signed(phase - (int32_t)target_phase_us, period);
    if (err >= -600 && err <= 600) {
        s_sync_locked = true;
        s_reacquire_until_us = 0;
        return err / 4;
    }
    s_sync_locked = false;
    // Step smoothly (at most +-800 us per 100 ms) so sweep spacing stays uniform while converging.
    if (err > 800) return 800;
    if (err < -800) return -800;
    return err;
}

void slaprf_ble_set_sync_enabled(bool on) {
    s_sync_enabled = on;
    if (!on) s_sync_locked = false;
}

void slaprf_ble_trigger_reacquire(int64_t duration_us) {
    reset_phase_window(duration_us);
}

/* ---- GATT ------------------------------------------------------------------------------------- */

static int chr_access(uint16_t conn_handle, uint16_t attr_handle, struct ble_gatt_access_ctxt *ctxt, void *arg) {
    (void)conn_handle;
    (void)attr_handle;
    (void)arg;
    if (ctxt->op != BLE_GATT_ACCESS_OP_WRITE_CHR) {
        return BLE_ATT_ERR_UNLIKELY;
    }
    uint8_t buf[MAX_NOTIFY_BYTES + 8];
    uint16_t len = 0;
    const uint16_t om_len = OS_MBUF_PKTLEN(ctxt->om);
    if (om_len > sizeof(buf) || ble_hs_mbuf_to_flat(ctxt->om, buf, sizeof(buf), &len) != 0) {
        return BLE_ATT_ERR_INVALID_ATTR_VALUE_LEN;
    }
    s_rx_writes++;
    if (len > 0 && s_rx_sb != NULL) {
        xStreamBufferSend(s_rx_sb, buf, len, 0); // Never block the NimBLE host task
    }
    return 0;
}

static const struct ble_gatt_svc_def s_svcs[] = {
    {
        .type = BLE_GATT_SVC_TYPE_PRIMARY,
        .uuid = &s_svc_uuid.u,
        .characteristics =
            (struct ble_gatt_chr_def[]){
                {
                    .uuid = &s_rx_uuid.u,
                    .access_cb = chr_access,
                    .flags = BLE_GATT_CHR_F_WRITE | BLE_GATT_CHR_F_WRITE_NO_RSP,
                },
                {
                    .uuid = &s_tx_uuid.u,
                    .access_cb = chr_access,
                    .val_handle = &s_tx_handle,
                    .flags = BLE_GATT_CHR_F_NOTIFY,
                },
                {0},
            },
    },
    {0},
};

/* ---- GAP -------------------------------------------------------------------------------------- */

static int gap_event(struct ble_gap_event *event, void *arg);

static void update_scan_rsp(void) {
    s_mfg[12] = s_adv_paired ? 0x01U : 0x00U;
    struct ble_hs_adv_fields rsp;
    memset(&rsp, 0, sizeof(rsp));
    rsp.name = (const uint8_t *)s_name;
    rsp.name_len = (uint8_t)strlen(s_name);
    rsp.name_is_complete = 1;
    rsp.mfg_data = s_mfg;
    rsp.mfg_data_len = sizeof(s_mfg);
    int rc = ble_gap_adv_rsp_set_fields(&rsp);
    if (rc != 0) {
        ESP_LOGW(TAG, "scan rsp rc=%d", rc);
    }
}

static void advertise(void) {
    struct ble_hs_adv_fields f;
    memset(&f, 0, sizeof(f));
    f.flags = BLE_HS_ADV_F_DISC_GEN | BLE_HS_ADV_F_BREDR_UNSUP;
    f.uuids128 = &s_svc_uuid;
    f.num_uuids128 = 1;
    f.uuids128_is_complete = 1;
    int rc = ble_gap_adv_set_fields(&f);
    if (rc != 0) {
        ESP_LOGW(TAG, "adv fields rc=%d", rc);
        return;
    }

    update_scan_rsp();

    struct ble_gap_adv_params p;
    memset(&p, 0, sizeof(p));
    p.conn_mode = BLE_GAP_CONN_MODE_UND;
    p.disc_mode = BLE_GAP_DISC_MODE_GEN;
    p.itvl_min = BLE_GAP_ADV_ITVL_MS(100);
    p.itvl_max = BLE_GAP_ADV_ITVL_MS(150);
    rc = ble_gap_adv_start(s_own_addr_type, NULL, BLE_HS_FOREVER, &p, gap_event, NULL);
    if (rc != 0 && rc != BLE_HS_EALREADY) {
        ESP_LOGW(TAG, "adv start rc=%d", rc);
    }
}

static void request_interval(uint16_t conn, uint8_t idx) {
    if (idx >= sizeof(k_itvl_pref) / sizeof(k_itvl_pref[0])) return;
    struct ble_gap_upd_params up = {
        .itvl_min = k_itvl_pref[idx].min_itvl,
        .itvl_max = k_itvl_pref[idx].max_itvl,
        .latency = 0,
        .supervision_timeout = 400, // 4 s
        .min_ce_len = 0,
        .max_ce_len = 0,
    };
    s_itvl_try = idx;
    s_itvl_req_us = esp_timer_get_time();
    const int rc = ble_gap_update_params(conn, &up);
    if (rc != 0) {
        ESP_LOGW(TAG, "conn param update (%u..%u x 1.25 ms) rc=%d", k_itvl_pref[idx].min_itvl,
                 k_itvl_pref[idx].max_itvl, rc);
    }
}

static void refresh_conn_desc(uint16_t conn) {
    struct ble_gap_conn_desc d;
    if (ble_gap_conn_find(conn, &d) == 0) {
        s_itvl_us = (uint32_t)d.conn_itvl * 1250U;
    }
}

static int gap_event(struct ble_gap_event *event, void *arg) {
    (void)arg;
    switch (event->type) {
    case BLE_GAP_EVENT_CONNECT:
        if (event->connect.status == 0) {
            s_conn = event->connect.conn_handle;
            s_conn_since_us = esp_timer_get_time();
            s_subscribed = false;
            s_mtu = 23;
            s_phy = 1;
            s_connects++;
            s_phase_us = -1;
            reset_phase_window(1200000);
            refresh_conn_desc(s_conn);
            ble_gap_set_data_len(s_conn, 251, 2120);
#if CONFIG_BT_NIMBLE_50_FEATURE_SUPPORT
            ble_gap_set_prefered_le_phy(s_conn, BLE_GAP_LE_PHY_2M_MASK, BLE_GAP_LE_PHY_2M_MASK, BLE_GAP_LE_PHY_CODED_ANY);
#endif
            s_itvl_try = 0;
            s_itvl_req_us = 0;
        } else {
            advertise();
        }
        return 0;
    case BLE_GAP_EVENT_DISCONNECT: {
        s_conn = BLE_HS_CONN_HANDLE_NONE;
        s_conn_since_us = 0;
        s_subscribed = false;
        s_itvl_us = 0;
        s_sync_locked = false;
        s_reacquire_until_us = 0;
        s_phase_us = -1;
        if (s_on_event) s_on_event(false);
        advertise();
        return 0;
    }
    case BLE_GAP_EVENT_SUBSCRIBE:
        if (event->subscribe.attr_handle == s_tx_handle) {
            const bool now = event->subscribe.cur_notify != 0;
            const bool was = s_subscribed;
            s_subscribed = now;
            if (now) {
                reset_phase_window(900000);
                // Only ask for 20 ms if the central gave us a slow (> 25 ms) interval; leave fast
                // central intervals (such as Android CONNECTION_PRIORITY_HIGH 11.25-15 ms) untouched.
                if (s_itvl_us == 0 || s_itvl_us > 25000U) {
                    request_interval(s_conn, 0);
                }
            }
            if (now != was && s_on_event) s_on_event(now);
        }
        return 0;
    case BLE_GAP_EVENT_MTU:
        s_mtu = event->mtu.value;
        return 0;
    case BLE_GAP_EVENT_CONN_UPDATE:
        refresh_conn_desc(event->conn_update.conn_handle);
        if (event->conn_update.status == 0) {
            // Connection interval / anchor just moved: discard stale phase samples and re-lock immediately.
            reset_phase_window(800000);
        } else if (s_itvl_try + 1 < (uint8_t)(sizeof(k_itvl_pref) / sizeof(k_itvl_pref[0]))) {
            // Central rejected this interval (e.g. Windows rejecting 10 ms): immediately ask for 20 ms.
            request_interval(event->conn_update.conn_handle, (uint8_t)(s_itvl_try + 1));
        }
        return 0;
    case BLE_GAP_EVENT_CONN_UPDATE_REQ:
        return 0; // Accept the central's parameters; the watchdog below asks again if they don't fit
#if CONFIG_BT_NIMBLE_50_FEATURE_SUPPORT
    case BLE_GAP_EVENT_PHY_UPDATE_COMPLETE:
        if (event->phy_updated.status == 0) s_phy = event->phy_updated.tx_phy;
        return 0;
#endif
    case BLE_GAP_EVENT_ADV_COMPLETE:
        advertise();
        return 0;
    default:
        return 0;
    }
}

static void on_sync(void) {
    int rc = ble_hs_util_ensure_addr(0);
    if (rc == 0) rc = ble_hs_id_infer_auto(0, &s_own_addr_type);
    if (rc != 0) {
        ESP_LOGE(TAG, "no BLE address (rc=%d)", rc);
        return;
    }
    s_synced = true;
    advertise();
}

static void on_reset(int reason) {
    s_synced = false;
    ESP_LOGW(TAG, "NimBLE host reset, reason=%d", reason);
}

static void host_task(void *param) {
    (void)param;
    nimble_port_run();
    nimble_port_freertos_deinit();
}

/* ---- Byte-stream tasks ------------------------------------------------------------------------ */

bool slaprf_ble_connected(void) {
    return s_conn != BLE_HS_CONN_HANDLE_NONE;
}

int64_t slaprf_ble_connected_us(void) {
    if (s_conn == BLE_HS_CONN_HANDLE_NONE || s_conn_since_us <= 0) {
        return 0;
    }
    const int64_t diff = esp_timer_get_time() - s_conn_since_us;
    return diff > 0 ? diff : 0;
}

bool slaprf_ble_ready(void) {
    return s_conn != BLE_HS_CONN_HANDLE_NONE && s_subscribed;
}

void slaprf_ble_disconnect(void) {
    const uint16_t conn = s_conn;
    if (conn != BLE_HS_CONN_HANDLE_NONE) {
        ble_gap_terminate(conn, BLE_ERR_REM_USER_CONN_TERM);
    }
}

void slaprf_ble_set_paired_flag(bool paired) {
    s_adv_paired = paired;
    if (s_synced && s_conn == BLE_HS_CONN_HANDLE_NONE) {
        ble_gap_adv_stop();
        advertise();
    }
}

static inline void ring_reset(byte_ring_t *r) {
    r->head = 0;
    r->tail = 0;
    r->used = 0;
}

static inline size_t ring_free_space(const byte_ring_t *r) {
    return r->cap - r->used;
}

static void ring_write_raw(byte_ring_t *r, const uint8_t *src, size_t n) {
    size_t first = r->cap - r->tail;
    if (first > n) first = n;
    memcpy(r->buf + r->tail, src, first);
    if (n > first) {
        memcpy(r->buf, src + first, n - first);
    }
    r->tail = (r->tail + n) % r->cap;
    r->used += n;
}

static void ring_read_raw(byte_ring_t *r, uint8_t *dst, size_t n) {
    size_t first = r->cap - r->head;
    if (first > n) first = n;
    if (dst != NULL) {
        memcpy(dst, r->buf + r->head, first);
        if (n > first) {
            memcpy(dst + first, r->buf, n - first);
        }
    }
    r->head = (r->head + n) % r->cap;
    r->used -= n;
}

static inline uint16_t ring_peek_u16(const byte_ring_t *r) {
    const uint8_t lo = r->buf[r->head];
    const uint8_t hi = r->buf[(r->head + 1U) % r->cap];
    return (uint16_t)lo | ((uint16_t)hi << 8);
}

size_t slaprf_ble_write(const void *data, size_t len, uint32_t timeout_ms) {
    if (!slaprf_ble_ready() || s_ctrl_ring.buf == NULL || s_telem_ring.buf == NULL ||
        s_tx_mutex == NULL || data == NULL || len == 0) {
        return 0;
    }

    // 1. Real-time non-blocking telemetry / log record (`timeout_ms == 0`):
    //    Enqueue atomically into `s_telem_ring`. When BLE RF interference slows draining, evict the
    //    OLDEST complete telemetry record(s) from the head so crossing latency stays < 120 ms and
    //    records are never sliced in half (`0` host CRC resyncs).
    if (timeout_ms == 0) {
        if (len > TELEM_MAX_RECORD || (2U + len) > s_telem_ring.cap) {
            s_tx_drops += (uint32_t)len;
            return 0;
        }
        if (xSemaphoreTake(s_tx_mutex, 0) != pdTRUE) {
            s_tx_drops += (uint32_t)len;
            return 0;
        }
        if (!slaprf_ble_ready()) {
            xSemaphoreGive(s_tx_mutex);
            return 0;
        }
        while (ring_free_space(&s_telem_ring) < (2U + len) && s_telem_ring.used >= 2U) {
            const uint16_t old_len = ring_peek_u16(&s_telem_ring);
            if (old_len == 0 || (size_t)(2U + old_len) > s_telem_ring.used) {
                s_tx_drops += (uint32_t)s_telem_ring.used;
                ring_reset(&s_telem_ring);
                break;
            }
            ring_read_raw(&s_telem_ring, NULL, 2U + (size_t)old_len);
            s_tx_drops += (uint32_t)old_len;
        }
        if (ring_free_space(&s_telem_ring) < (2U + len)) {
            xSemaphoreGive(s_tx_mutex);
            s_tx_drops += (uint32_t)len;
            return 0;
        }
        const uint16_t rec_len = (uint16_t)len;
        const uint8_t hdr[2] = {(uint8_t)(rec_len & 0xFFU), (uint8_t)(rec_len >> 8)};
        ring_write_raw(&s_telem_ring, hdr, 2U);
        ring_write_raw(&s_telem_ring, (const uint8_t *)data, len);
        xSemaphoreGive(s_tx_mutex);
        if (s_tx_wake != NULL) {
            xSemaphoreGive(s_tx_wake);
        }
        return len;
    }

    // 2. Reliable control / JSON message (`timeout_ms > 0`: SLAPRF?, STATUS?, BOOTLOG?, @ok):
    //    `s_tx_lock` in `slaprf_ble_console.c` already serializes callers; reserve `s_ctrl_msg_rem`
    //    so `tx_task` drains the entire line/block contiguously without splicing a `0x1E` binary
    //    record into the middle of a JSON line.
    if (xSemaphoreTake(s_tx_mutex, pdMS_TO_TICKS(timeout_ms)) != pdTRUE) {
        s_tx_drops += (uint32_t)len;
        return 0;
    }
    if (!slaprf_ble_ready()) {
        xSemaphoreGive(s_tx_mutex);
        return 0;
    }
    s_ctrl_msg_rem += len;
    const uint8_t *p = (const uint8_t *)data;
    size_t written = 0;
    TickType_t chunk_deadline = xTaskGetTickCount() + pdMS_TO_TICKS(timeout_ms);

    while (written < len && slaprf_ble_ready()) {
        const size_t avail = ring_free_space(&s_ctrl_ring);
        if (avail > 0) {
            size_t chunk = len - written;
            if (chunk > avail) chunk = avail;
            ring_write_raw(&s_ctrl_ring, p + written, chunk);
            written += chunk;
            xSemaphoreGive(s_tx_mutex);
            if (s_tx_wake != NULL) {
                xSemaphoreGive(s_tx_wake);
            }
            if (written >= len) {
                return written;
            }
            // Refresh the stall deadline whenever forward progress was made (supports 4 KB BOOTLOG?).
            chunk_deadline = xTaskGetTickCount() + pdMS_TO_TICKS(timeout_ms);
            vTaskDelay(pdMS_TO_TICKS(4));
            if (xSemaphoreTake(s_tx_mutex, pdMS_TO_TICKS(timeout_ms)) != pdTRUE) {
                break;
            }
            continue;
        }
        if ((int32_t)(chunk_deadline - xTaskGetTickCount()) <= 0) {
            // Timed out stalled: release the unwritten reservation so `tx_task` returns cleanly to telemetry.
            const size_t rem_unwritten = len - written;
            if (s_ctrl_msg_rem >= rem_unwritten) {
                s_ctrl_msg_rem -= rem_unwritten;
            } else {
                s_ctrl_msg_rem = s_ctrl_ring.used;
            }
            xSemaphoreGive(s_tx_mutex);
            s_tx_drops += (uint32_t)rem_unwritten;
            return written;
        }
        xSemaphoreGive(s_tx_mutex);
        vTaskDelay(pdMS_TO_TICKS(4));
        const int32_t rem_ticks = (int32_t)(chunk_deadline - xTaskGetTickCount());
        if (rem_ticks <= 0 || xSemaphoreTake(s_tx_mutex, (TickType_t)rem_ticks) != pdTRUE) {
            if (xSemaphoreTake(s_tx_mutex, pdMS_TO_TICKS(20)) == pdTRUE) {
                const size_t rem_unwritten = len - written;
                if (s_ctrl_msg_rem >= rem_unwritten) {
                    s_ctrl_msg_rem -= rem_unwritten;
                } else {
                    s_ctrl_msg_rem = s_ctrl_ring.used;
                }
                xSemaphoreGive(s_tx_mutex);
            }
            s_tx_drops += (uint32_t)(len - written);
            return written;
        }
    }

    if (written < len) {
        const size_t rem_unwritten = len - written;
        if (s_ctrl_msg_rem >= rem_unwritten) {
            s_ctrl_msg_rem -= rem_unwritten;
        } else {
            s_ctrl_msg_rem = s_ctrl_ring.used;
        }
        s_tx_drops += (uint32_t)rem_unwritten;
    }
    xSemaphoreGive(s_tx_mutex);
    return written;
}

/** Drains control and whole-record telemetry queues into GATT notifications of up to ATT_MTU - 3 bytes. */
static void tx_task(void *arg) {
    (void)arg;
    static uint8_t buf[MAX_NOTIFY_BYTES];
    static uint8_t telem_carry[TELEM_MAX_RECORD];
    size_t carry_pos = 0;
    size_t carry_len = 0;
    bool in_ctrl_msg = false;
    bool prefer_ctrl = true;
    int64_t next_maint_us = 0;

    for (;;) {
        const int64_t now = esp_timer_get_time();
        if (now >= next_maint_us) {
            next_maint_us = now + 250000;
            const uint16_t conn = s_conn;
            if (conn != BLE_HS_CONN_HANDLE_NONE) {
                int8_t rssi = 0;
                if (ble_gap_conn_rssi(conn, &rssi) == 0) s_rssi = rssi;
                refresh_conn_desc(conn);
                // Request 20 ms (Linux/Windows) or 15 ms (macOS/iOS) if central settled on > 25 ms.
                const uint32_t itvl = s_itvl_us;
                if (s_subscribed && itvl > 25000U && now - s_itvl_req_us > 900000 &&
                    s_itvl_try + 1 < (uint8_t)(sizeof(k_itvl_pref) / sizeof(k_itvl_pref[0]))) {
                    request_interval(conn, (uint8_t)(s_itvl_try + 1));
                }
            }
        }

        if (!slaprf_ble_ready()) {
            carry_pos = 0;
            carry_len = 0;
            in_ctrl_msg = false;
            if (s_tx_mutex != NULL && xSemaphoreTake(s_tx_mutex, pdMS_TO_TICKS(10)) == pdTRUE) {
                ring_reset(&s_ctrl_ring);
                ring_reset(&s_telem_ring);
                s_ctrl_msg_rem = 0;
                xSemaphoreGive(s_tx_mutex);
            }
            vTaskDelay(pdMS_TO_TICKS(20));
            continue;
        }

        size_t cap = s_mtu > 3 ? (size_t)(s_mtu - 3) : MIN_NOTIFY_BYTES;
        if (cap > MAX_NOTIFY_BYTES) cap = MAX_NOTIFY_BYTES;
        if (cap < MIN_NOTIFY_BYTES) cap = MIN_NOTIFY_BYTES;

        size_t n = 0;
        if (carry_pos < carry_len) {
            n = carry_len - carry_pos;
            if (n > cap) n = cap;
            memcpy(buf, telem_carry + carry_pos, n);
            carry_pos += n;
            if (carry_pos >= carry_len) {
                carry_pos = 0;
                carry_len = 0;
            }
        } else if (xSemaphoreTake(s_tx_mutex, pdMS_TO_TICKS(20)) == pdTRUE) {
            if (in_ctrl_msg) {
                if (s_ctrl_msg_rem == 0) {
                    in_ctrl_msg = false;
                } else if (s_ctrl_ring.used > 0) {
                    n = s_ctrl_ring.used;
                    if (n > s_ctrl_msg_rem) n = s_ctrl_msg_rem;
                    if (n > cap) n = cap;
                    ring_read_raw(&s_ctrl_ring, buf, n);
                    s_ctrl_msg_rem -= n;
                    if (s_ctrl_msg_rem == 0) {
                        in_ctrl_msg = false;
                        prefer_ctrl = false;
                    }
                }
            }

            if (n == 0 && !in_ctrl_msg) {
                const bool has_ctrl = s_ctrl_ring.used > 0 && s_ctrl_msg_rem > 0;
                const bool has_telem = s_telem_ring.used >= 2U;
                if (has_ctrl && (prefer_ctrl || !has_telem)) {
                    in_ctrl_msg = true;
                    n = s_ctrl_ring.used;
                    if (n > s_ctrl_msg_rem) n = s_ctrl_msg_rem;
                    if (n > cap) n = cap;
                    ring_read_raw(&s_ctrl_ring, buf, n);
                    s_ctrl_msg_rem -= n;
                    if (s_ctrl_msg_rem == 0) {
                        in_ctrl_msg = false;
                        prefer_ctrl = false;
                    }
                } else if (has_telem) {
                    // Pack whole [0x1E][len][0xC5 ...] records into one <= 244 B GATT notification.
                    while (s_telem_ring.used >= 2U) {
                        const uint16_t rec_len = ring_peek_u16(&s_telem_ring);
                        if (rec_len == 0 || rec_len > TELEM_MAX_RECORD ||
                            (size_t)(2U + rec_len) > s_telem_ring.used) {
                            ring_reset(&s_telem_ring);
                            break;
                        }
                        if (n == 0 && (size_t)rec_len > cap) {
                            // MTU still 23 before exchange completes: pop whole record into carry.
                            ring_read_raw(&s_telem_ring, NULL, 2U);
                            ring_read_raw(&s_telem_ring, telem_carry, (size_t)rec_len);
                            carry_len = (size_t)rec_len;
                            n = cap;
                            memcpy(buf, telem_carry, n);
                            carry_pos = n;
                            break;
                        }
                        if (n + (size_t)rec_len > cap) {
                            break;
                        }
                        ring_read_raw(&s_telem_ring, NULL, 2U);
                        ring_read_raw(&s_telem_ring, buf + n, (size_t)rec_len);
                        n += (size_t)rec_len;
                    }
                    prefer_ctrl = true;
                }
            }
            xSemaphoreGive(s_tx_mutex);
        }

        if (n == 0) {
            if (s_tx_wake != NULL) {
                xSemaphoreTake(s_tx_wake, pdMS_TO_TICKS(in_ctrl_msg ? 4 : 50));
            } else {
                vTaskDelay(pdMS_TO_TICKS(4));
            }
            continue;
        }

        // Never drop an already-dequeued notification chunk while connected: hold and pace across
        // transient NimBLE ACL/MSYS congestion so zero JSON lines or binary 0x1E records ever tear.
        // Incoming 50 Hz sweeps continue non-blocking into `s_telem_ring` (head-dropping whole
        // oldest records if congestion exceeds TELEM_RING_BYTES).
        while (slaprf_ble_ready()) {
            struct os_mbuf *om = ble_hs_mbuf_from_flat(buf, (uint16_t)n);
            if (om == NULL) {
                vTaskDelay(pdMS_TO_TICKS(3));
                continue;
            }
            const int rc = ble_gatts_notify_custom(s_conn, s_tx_handle, om);
            if (rc == 0) {
                s_tx_notifies++;
                s_tx_bytes += (uint32_t)n;
                break;
            }
            if (rc != BLE_HS_ENOMEM && rc != BLE_HS_EBUSY) {
                s_tx_drops += (uint32_t)n;
                break;
            }
            vTaskDelay(pdMS_TO_TICKS(3));
        }
    }
}

static void rx_task(void *arg) {
    (void)arg;
    uint8_t buf[128];
    for (;;) {
        const size_t n = xStreamBufferReceive(s_rx_sb, buf, sizeof(buf), portMAX_DELAY);
        if (n > 0 && s_on_rx) {
            s_on_rx(buf, n);
        }
    }
}

void slaprf_ble_get_stats(slaprf_ble_stats_t *out) {
    if (out == NULL) return;
    memset(out, 0, sizeof(*out));
    out->connected = slaprf_ble_ready();
    out->interval_us = s_conn != BLE_HS_CONN_HANDLE_NONE ? s_itvl_us : 0;
    out->mtu = s_mtu;
    out->phy = s_phy;
    out->tx_notifies = s_tx_notifies;
    out->tx_bytes = s_tx_bytes;
    out->tx_drops = s_tx_drops;
    out->rx_writes = s_rx_writes;
    out->nocp_events = s_nocp_events;
    out->sync_enabled = s_sync_enabled;
    out->sync_locked = s_sync_locked;
    out->phase_us = s_phase_us;
    out->connects = s_connects;
    out->rssi = s_conn != BLE_HS_CONN_HANDLE_NONE ? s_rssi : 0;
}

void slaprf_ble_link_start(const char *label, uint32_t fingerprint, uint8_t role, const uint8_t fw_version[3],
                           bool paired, slaprf_ble_rx_cb_t on_rx, slaprf_ble_event_cb_t on_event) {
    s_on_rx = on_rx;
    s_on_event = on_event;
    s_adv_paired = paired;
    s_ctrl_ring.buf = (uint8_t *)malloc(CTRL_RING_BYTES);
    s_ctrl_ring.cap = s_ctrl_ring.buf ? CTRL_RING_BYTES : 0;
    ring_reset(&s_ctrl_ring);
    s_telem_ring.buf = (uint8_t *)malloc(TELEM_RING_BYTES);
    s_telem_ring.cap = s_telem_ring.buf ? TELEM_RING_BYTES : 0;
    ring_reset(&s_telem_ring);
    s_ctrl_msg_rem = 0;
    s_rx_sb = xStreamBufferCreate(RX_BUFFER_BYTES, 1);
    s_tx_mutex = xSemaphoreCreateMutex();
    s_tx_wake = xSemaphoreCreateBinary();

    // Scan-response name "SlapRF <label>" (at most 14 characters so 16 + 15 <= 31-byte scan response).
    char clean[16] = {0};
    int ci = 0;
    for (int i = 0; label != NULL && label[i] && ci < 7; i++) {
        const char c = label[i];
        if (c >= 0x20 && c < 0x7F) clean[ci++] = c;
    }
    snprintf(s_name, sizeof(s_name), ci ? "SlapRF %s" : "SlapRF Hub", clean);
    s_name[14] = 0;

    // Manufacturer data: 0xFFFF (no company ID), 'S' 'R', fingerprint LE, role, fw version, flags.
    s_mfg[0] = 0xFF;
    s_mfg[1] = 0xFF;
    s_mfg[2] = 'S';
    s_mfg[3] = 'R';
    s_mfg[4] = (uint8_t)(fingerprint & 0xFF);
    s_mfg[5] = (uint8_t)((fingerprint >> 8) & 0xFF);
    s_mfg[6] = (uint8_t)((fingerprint >> 16) & 0xFF);
    s_mfg[7] = (uint8_t)((fingerprint >> 24) & 0xFF);
    s_mfg[8] = role;
    s_mfg[9] = fw_version ? fw_version[0] : 0;
    s_mfg[10] = fw_version ? fw_version[1] : 0;
    s_mfg[11] = fw_version ? fw_version[2] : 0;
    s_mfg[12] = paired ? 0x01U : 0x00U;

    if (nimble_port_init() != ESP_OK) {
        ESP_LOGE(TAG, "nimble_port_init failed");
        return;
    }
    ble_hs_cfg.sync_cb = on_sync;
    ble_hs_cfg.reset_cb = on_reset;
    ble_svc_gap_init();
    ble_svc_gatt_init();
    if (ble_gatts_count_cfg(s_svcs) != 0 || ble_gatts_add_svcs(s_svcs) != 0) {
        ESP_LOGE(TAG, "GATT service registration failed");
        return;
    }
    ble_svc_gap_device_name_set(s_name);
    ble_att_set_preferred_mtu(247);

    // Low priority (below the console reply path but above app_main's spin): the TX drain only
    // needs to keep up with ~3 KB/s of Hub frames plus occasional status lines.
    xTaskCreate(tx_task, "slaprf_ble_tx", 3072, NULL, 3, NULL);
    xTaskCreate(rx_task, "slaprf_ble_rx", 4096, NULL, 2, NULL);
    nimble_port_freertos_init(host_task);
}
