# Tự đăng bài lên kênh Telegram (GitHub Actions)

Workflow `.github/workflows/telegram-post.yml` chạy `scripts/telegram-post.js` hai lần mỗi ngày:

| Bài | Giờ VN | Cron (UTC) |
|---|---|---|
| Trước phiên Mỹ (`--mode pre`) | ~19:40–20:05 | `40 12 * * *` |
| Kết quả phiên Mỹ đêm qua (`--mode result`) | ~07:00 | `0 0 * * *` |

## Cài đặt
1. Repo → **Settings → Secrets and variables → Actions → New repository secret**, tên `TELEGRAM_BOT_TOKEN`, giá trị là token của @botbtc1995_bot.
2. Sau khi merge: tab **Actions → Telegram post → Run workflow**. Mặc định là *dry run* (chỉ in nội dung bài vào log). Bỏ tick `dry_run` để đăng thật.

Không có secret thì workflow bỏ qua với một cảnh báo, không báo lỗi. Lỗi dữ liệu → job đỏ, không đăng gì.

## Cách hoạt động
- Script nạp nguyên các hàm chiến lược từ `index.html` của repo (`orbInd`, `runOrb`, `orbStep`, `orbTrade`…) nên luôn khớp với app; không viết lại chiến lược.
- Bài "kết quả" mô phỏng lùi 6 ngày (như nút Backtest của app) nên lệnh mở từ các đêm trước vẫn được tính và báo cáo; 1 lệnh/lần, Full 50$ × 20, TP1 1,25R.
- Dữ liệu: thử Binance Futures trước; GitHub chạy ở Mỹ nên thường bị chặn (HTTP 451) → tự chuyển sang Spot (`data-api.binance.vision`). Giá Spot gần như trùng Futures nhưng có thể lệch nhẹ (vài $ PnL).
- Lọc VWAP: mặc định tắt như app. Bật bằng repo variable `ORB_VWAP=1`.

## Chạy thử trên máy
```
DRY_RUN=1 node scripts/telegram-post.js --mode pre --force
DRY_RUN=1 node scripts/telegram-post.js --mode result --now 2026-12-11T00:00:00Z   # giả lập 07:00 VN ngày 11/12
DATA_SOURCE=spot DRY_RUN=1 node scripts/telegram-post.js --mode result              # ép dùng Spot
```

## Lưu ý
- GitHub tự tắt workflow theo lịch của repo công khai sau 60 ngày không có hoạt động (commit…); khi đó chỉ cần bấm "Enable workflow".
- Cron của GitHub thường trễ 5–15 phút, có lúc hơn. Bài "trước phiên" tự bỏ qua nếu chạy sau 21:00 giờ VN.
- Nếu còn lịch đăng khác (trợ lý) thì tắt đi để khỏi đăng trùng.
