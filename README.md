# Bot Futures v4 – tín hiệu & bot giao dịch Binance Futures

Web app chạy trên iPhone Safari (cài vào Màn hình chính được). 4 tab: Tổng quan, Tín hiệu, Lệnh, Cài đặt.

- **Chiến lược Mới (mặc định)** – H4 + xu hướng D1, cho SOL, DOGE, XRP: điểm 8 điều kiện ≥ 7/8, cùng chiều EMA200 khung D1, ADX ≥ 20. SL 2×ATR; chốt 50% ở 1,5R rồi dời SL về hoà vốn; phần còn lại trailing 5×ATR.
- **Chiến lược Cũ** (H1 + H4) vẫn chọn được trong Cài đặt để so sánh – luật này lỗ sau phí.
- **Chế độ tài khoản:** Giả lập / Testnet Binance / Tiền thật (có hộp xác nhận).
- API key/secret chỉ lưu trong localStorage của máy và chỉ gửi tới Binance. Hãy tạo key chỉ bật "Enable Futures", **không** bật quyền rút tiền.

**Lưu ý:** Backtest là dữ liệu quá khứ, không đảm bảo kết quả tương lai. Nên chạy Giả lập/Testnet trước.
