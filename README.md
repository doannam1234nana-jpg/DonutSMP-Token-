# DonutSMP Ban Checker

Tool local (Node.js) kiểm tra token Minecraft còn sống hay bị ban trên DonutSMP, kèm lấy stats (Money / Playtime / Kills / Deaths / Followers) qua Dialog GUI — không cần chat nên acc bị mute vẫn check được.

## ⚠️ Lưu ý trước khi dùng

- Token Minecraft là **credential** — ai có token dùng được tài khoản. **Không chia sẻ token, không dùng token của người khác.**
- Chỉ dùng với tài khoản của bạn hoặc tài khoản bạn được phép kiểm tra.
- Việc dùng tool có thể vi phạm ToS của DonutSMP. Tự chịu trách nhiệm.
- Chạy nhiều acc từ một IP dễ bị flag — xem mục "IP bị flag".

## Yêu cầu

- **Windows** (bản `.exe` hoặc chạy source đều được).
- Nếu chạy source: **Node.js 18+** (khuyến nghị 20+).
- Kết nối Internet tới `api.minecraftservices.com` và `donutsmp.net:25565`.

## Cách 1 — Chạy bằng file `.exe` (không cần cài gì)

1. Tải `donut-checker.exe` ở mục **Releases**.
2. Double-click để chạy. Cửa sổ đen hiện:
   ```
   ✅ Server sẵn sàng: http://127.0.0.1:8899
   ```
3. Mở trình duyệt: **http://127.0.0.1:8899**
4. Dán token Minecraft vào ô **Danh sách token** (hoặc upload file `.txt`) → bấm **▶ Bắt đầu**.
5. Xem log realtime; acc xong hiện trong bảng **Acc UNBANNED** — **click vào tên acc để copy token**.
6. Các file kết quả nằm cùng thư mục với `donut-checker.exe`:
   - `donut_unbanned.txt` — acc không ban
   - `donut_need_rename.txt` — acc cần đổi tên
   - `donut_banned.txt` — acc bị ban
   - `donut_errors.txt` — lỗi khác
   - `donut_stats.txt` — stats các acc đã lấy được

> **Windows Defender / antivirus có thể báo nhầm** vì file `.exe` đóng gói cả runtime Node. Có thể:
> - Bấm *More info → Run anyway*.
> - Hoặc thêm exclusion cho file exe.
> - Hoặc tự build lại từ source (mục "Build từ source") để chắc chắn.

## Cách 2 — Chạy bằng source (cần Node.js)

```bash
git clone <repo-url>
cd donut-checker
npm install
node donut-web.js
```

Mở `http://127.0.0.1:8899`.

## Cách dùng web UI

1. **Cấu hình** (có thể để mặc định):
   - `Delay` — thời gian nghỉ giữa các acc (mặc định 3500ms). Nếu gặp nhiều `ECONNRESET` → tăng lên 6000–10000ms.
   - `Version` — mặc định `1.21.11`. Đây là phiên bản gửi lên DonutSMP để nhận Dialog API.
   - `Check stats qua GUI` — bật để lấy Money/Playtime/Kills/Deaths/Followers. Tắt nếu chỉ muốn check ban cho nhanh.
   - `Webhook URL` — Discord webhook nhận thông báo (để trống nếu không dùng).
2. **Danh sách token** — dán trực tiếp hoặc upload file `.txt` (mỗi token một dòng, có thể kèm `[label]` ở dòng trên).
3. Bấm **▶ Bắt đầu**.
4. Theo dõi **Log**, **Tiến độ** (có ETA + thời gian chạy), **Acc UNBANNED**.

## Ý nghĩa trạng thái

| Trạng thái | Ý nghĩa |
|---|---|
| ✅ UNBANNED | Token sống, acc vào được DonutSMP (không ban). Nếu bật check stats sẽ hiện stats. |
| ✅ (IP_FLAGGED→UNBANNED) | Server trả "IP has been involved with illegal activity". Bản chất acc không ban — reset modem rồi chạy lại sau. |
| ✏️ NEED_RENAME | Acc sống nhưng IGN bị DonutSMP chặn (buộc đổi tên). |
| 🚫 BANNED | Acc bị ban. Log kèm lý do, thời gian còn lại, Ban ID. |
| ⚠️ ERROR | Lỗi mạng / timeout / token hết hạn / acc không sở hữu Minecraft Java. |

## IP bị flag

Nếu nhiều acc liên tiếp hiện `Your IP has been involved with illegal activity`:

1. Chạy hết batch hiện tại (các acc bị ban vẫn hiện ban bình thường).
2. **Reset modem** để đổi IP.
3. Chạy lại các acc đã bị `IP_FLAGGED` — thường sẽ ra `UNBANNED`.

Không nên reset modem liên tục giữa batch — sẽ làm loãng kết quả và dễ bị flag nặng hơn.

## Build từ source (tạo `.exe`)

```bash
npm install
npm run build
```

File exe ở `dist/donut-checker.exe`. Yêu cầu:
- Windows x64
- `@yao-pkg/pkg` tự tải runtime Node 20 về (cần Internet).

Nếu `pkg` báo lỗi thiếu file JSON của `minecraft-data`, kiểm tra `pkg.assets` trong `package.json` đã đúng chưa.

## Bảo mật

- Tool chạy **hoàn toàn cục bộ** tại `127.0.0.1:8899` — chỉ máy bạn truy cập được.
- Cookie/token chỉ gửi tới `api.minecraftservices.com` và `donutsmp.net`. Không gửi tới server bên thứ ba nào.
- Không để `HOST=0.0.0.0` khi không có auth — ai cùng mạng có thể vào web và lấy token của bạn.
- Tắt server sau khi dùng xong.

## Disclaimer

Tool cung cấp nguyên trạng (as-is). Tác giả không chịu trách nhiệm về việc tài khoản bị ban, bị khoá hay bất kỳ hậu quả nào khác. Tự chịu trách nhiệm trước DonutSMP và luật pháp hiện hành.
