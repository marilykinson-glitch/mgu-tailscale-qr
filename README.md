# Tailscale QR Activator (`mgu-tailscale-qr`)

Ứng dụng & công cụ trên **MGU Store** dành cho **BMW iDrive 7 (`ID7`) và iDrive 8 (`ID8`)**, giải quyết triệt để tình trạng mở app Tailscale trên xe nhưng **không hiển thị mã QR để đăng nhập** (treo `Starting…`, kẹt `NoState` / `NeedsLogin` / `Stopped`, thiếu `BrowseToURL`, kẹt DNS `resolv.conf` hoặc lỗi hiển thị ảnh trên GPU renderer).

## Tại sao Tailscale mặc định trên xe không hiện mã QR?

1. **Kẹt trạng thái `NoState` / `Starting` trên `tailscaled`**: Khi chưa có `NodeKey` hoặc phiên trước dở dang, `iteriodev_tailscale` chỉ gọi `PATCH /localapi/v0/prefs` mà không gọi `POST /localapi/v0/start` và khóa cứng nút bấm ở `Starting…`.
2. **Mất sự kiện `BrowseToURL` và khóa 1 lần `loginAsked = true`**: Nếu lúc vừa mở màn hình mạng Wi-Fi/4G Uplink hoặc DNS chưa kịp thông trong vài giây đầu, app cũ đặt `loginAsked = true` rồi bỏ cuộc vĩnh viễn, đứng ở *No login code yet*.
3. **Phụ thuộc GPU Renderer (`OP_IMAGE` protocol ≥ 3)**: App Tailscale cũ để trống RHMI gốc và chỉ vẽ qua GPU renderer; nếu renderer trên xe thiếu, lệch giao thức hoặc ẩn layer thì vùng QR trắng/xám đen hoàn toàn.
4. **Thiếu DNS trong `/run/iteriodev-tailscale/resolv.conf` hoặc quyền socket `0600`**.
5. **Đồng hồ Linux trên đầu MGU bị lệch ngày** (ví dụ lùi về quá khứ trước ngày `notBefore` của chứng chỉ SSL Let's Encrypt trên `controlplane.tailscale.com`): `tailscaled` bị từ chối kết nối HTTPS (`x509: certificate is not yet valid`), không lấy được link `AuthURL` để vẽ mã QR.

## Giải pháp trong repo này (`v1.1.2` / `gps-timesync v1.2.0`)

Repo cung cấp 3 thành phần cài trực tiếp từ **MGU Store** (hỗ trợ cả **iDrive 7** 10.25" / 12.3" và **iDrive 8** 14.9"):

1. **`tailscale_qr` — App "Tailscale QR"** (`apps/tailscale_qr`, `build: "unit"`):
   - Hiển thị **mã QR PNG độ tương phản cao ngay trên giao diện BMW RHMI gốc** (`ResourceBundle` Graphic) — **không phụ thuộc GPU renderer**, điều khiển mượt bằng cả cảm ứng lẫn núm xoay iDrive.
   - Mở luồng **`GET /localapi/v0/watch-ipn-bus?mask=0`** trước khi gọi **`POST /localapi/v0/start`** + **`PATCH /localapi/v0/prefs`** + **`POST /localapi/v0/login-interactive`** (giống hệt `tailscale up` chính hãng) và tự động thử lại thông minh đến khi nhận được mã QR.
   - Tự phát hiện **sai đồng hồ hệ thống / lỗi chứng chỉ SSL** qua HTTP `Date:` (không cần TLS/DNS) và cảnh báo rõ ngay trên màn hình xe cùng hướng dẫn khắc phục.
   - Có sẵn nút **Ép cấp mã QR mới (Force Re-auth)**, đặt tên xe nhanh (`bmw-mgu`, `mgu-car`, `mgu`), tạm ngắt/kết nối lại và đăng xuất 2 bước.
2. **`gps-timesync` — Dịch vụ nền "Đồng bộ giờ GPS tự động (GPS TimeSync)"** (`tools/gps-timesync`, `v1.2.0`):
   - **Khuyên cài cho xe bị `timemand` kéo giật ngược ngày về quá khứ sau vài giây (kể cả khi GPS của xe cũng đang lệch ngày)**: chạy ngầm liên tục mỗi giây qua systemd (`gps-timesync.service`), tự kiểm tra chéo ngày GPS với HTTP `Date:` (và mốc chuẩn đã lưu `/var/opt/gps-timesync/last-good-utc.json`) để **chặn không cho GPS lệch ngày ghi đè giờ chuẩn**, giữ đồng hồ Linux không bị `timemand` giật lùi và tự khởi động lại `iteriodev-tailscale` khi vừa kéo đúng giờ.
   - *(Lưu ý: Lần đầu cài `gps-timesync` qua MGU Store, cần **khởi động lại đầu MGU 1 lần** bằng cách giữ nút Volume ~30 giây hoặc bấm **Restart now** trong Store để BMW `recmgr` nạp và khởi chạy dịch vụ nền này.)*
3. **`tailscale-qr-fix` — Công cụ tuỳ chọn "Tailscale QR Fix (Root, Clock & DNS)"** (`tools/tailscale-qr-fix`):
   - Chạy quyền `root` ngay lúc bấm **Install / Update** trong Store (**không cần khởi động lại đầu MGU**): tự nạp DNS từ `mgu-uplink` kèm DNS dự phòng `1.1.1.1` / `8.8.8.8`, **tự đồng bộ đồng hồ Linux của đầu MGU qua HTTP `Date:`** (chạy bằng UID được `mgu-uplink` cấp quyền mạng, không phụ thuộc TLS/DNS) nếu lệch > 60 giây, khởi động lại `iteriodev-tailscale.service`, mở quyền `0666` cho `tailscaled.sock` và mồi sẵn link QR đăng nhập.

## Cách cài trên xe qua MGU Store

1. Mở **MGU Store** trên màn hình xe → **Settings (Cài đặt)** → **Add source (Thêm nguồn)**.
2. Nhập:
   ```
   marilykinson-glitch/mgu-tailscale-qr
   ```
3. Chọn nhánh **`tailscale-qr`** (hoặc `main`).
4. Quay lại mục **Store**:
   - Cài ứng dụng **Tailscale QR** (`tailscale_qr`).
   - *(Khuyên dùng nếu xe bị lệch giờ / `timemand` giật lùi giờ)*: Cài **Đồng bộ giờ GPS tự động (GPS TimeSync)** (`gps-timesync`), sau đó **khởi động lại đầu MGU 1 lần** (giữ nút Volume 30s) ở lần cài đầu tiên để `gps-timesync.service` bắt đầu chạy nền.
   - *(Tuỳ chọn nếu dịch vụ Tailscale dưới nền bị kẹt DNS/socket)*: Cài thêm (hoặc Update) công cụ **Tailscale QR Fix (Root, Clock & DNS)** (`tailscale-qr-fix`).
5. Mở **Tailscale QR** trong menu Apps của xe → mã QR đăng nhập sẽ tự động hiện lên để quét bằng điện thoại.

## Kiểm thử phát triển

```sh
node apps/tailscale_qr/tools/gen_rhmi.js
node apps/tailscale_qr/tools/make_icon.js
node tests/test_all.js
```
