# FigBA cho Chrome

FigBA kết nối file Figma Design đang mở trong Chrome với MCP bridge cục bộ `ba-figma`. Bộ cài này đã có sẵn các tệp cần để nạp vào Chrome.

## Cài đặt

1. Tải hoặc clone repo này vào thư mục cố định. Nếu tải ZIP, hãy giải nén.
2. Mở `chrome://extensions/`, bật **Chế độ dành cho nhà phát triển**, chọn **Tải tiện ích đã giải nén** và chọn thư mục chứa `manifest.json`.
3. Cài MCP bridge và các skill từ [BA Figma Skills](https://github.com/vietcuong2004/ba-figma-skills), rồi mở lại ứng dụng AI để chạy bridge.
4. Mở file Figma Design có quyền chỉnh sửa. Bấm **Kết nối** trong FigBA. Trong ứng dụng AI, chạy `figma_status` để xác nhận đúng file.

Chrome 116 trở lên là yêu cầu tối thiểu. FigBA bắt đầu kết nối khi bạn bấm **Kết nối**, và tìm MCP bridge qua `127.0.0.1` trên máy đang chạy Chrome.

## Nguồn và cập nhật

Mã nguồn và quy trình build của `web-engine.js` nằm trong [BA Figma Skills](https://github.com/vietcuong2004/ba-figma-skills). Khi có bản mới, cập nhật các tệp trong thư mục đã nạp rồi bấm **Tải lại** cho FigBA tại `chrome://extensions/`.
