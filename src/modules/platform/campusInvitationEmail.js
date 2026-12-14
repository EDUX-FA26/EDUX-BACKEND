"use strict";

function escapeHtml(value) {
  const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  return String(value).replace(/[&<>"']/g, (character) => entities[character]);
}

function buildCampusInvitationEmail({ school, invitation, clientUrl, rawToken, deploymentConfirmation }) {
  const verificationUrl = new URL(`${clientUrl}/onboarding`);
  if (!["https:", "http:"].includes(verificationUrl.protocol)) {
    throw Object.assign(new Error("CLIENT_URL_INVALID"), { code: "CLIENT_URL_INVALID" });
  }
  verificationUrl.searchParams.set("token", rawToken);
  const url = verificationUrl.toString();
  const email = invitation.recipient_email;
  const expiry = new Intl.DateTimeFormat("vi-VN", {
    dateStyle: "long",
    timeStyle: "short",
    timeZone: "Asia/Ho_Chi_Minh",
  }).format(new Date(invitation.expires_at));
  const includeDraft = Boolean(school.requires_service_activation || school.projected_student_count);
  const details = [
    ["Cơ sở", school.name],
    ["Mã cơ sở", school.code],
    ["Địa chỉ", school.address || "Cập nhật trong hồ sơ cơ sở"],
    ["Email quản trị", email],
    ...(school.projected_student_count
      ? [["Quy mô dự kiến", `${Number(school.projected_student_count).toLocaleString("vi-VN")} sinh viên`]]
      : []),
  ];
  const introduction = deploymentConfirmation
    ? `EDUX đã xác nhận triển khai cơ sở lúc ${deploymentConfirmation.time} (giờ Việt Nam), theo thỏa thuận phiên bản ${deploymentConfirmation.version}. Hãy tiếp nhận quyền School Admin bằng địa chỉ email trong thư này, đăng nhập để hoàn tất hồ sơ rồi chọn gói theo số lượng sinh viên. Dịch vụ sẽ được kích hoạt sau khi PayOS xác nhận thanh toán.`
    : "Bạn được mời tiếp nhận vai trò Quản trị viên cơ sở (School Admin) trên EDUX. Quyền quản trị trong lời mời áp dụng cho cơ sở dưới đây.";
  const deadline = `Liên kết dùng một lần và hết hạn lúc ${expiry} (giờ Việt Nam). Giữ liên kết riêng tư. Nếu liên kết hết hạn, hãy nhờ người gửi cấp lại lời mời.`;
  const steps = [
    ["Xác minh và tiếp nhận", "Mở liên kết trong email. Nếu email đã có tài khoản EDUX, đăng nhập bằng đúng email nhận lời mời rồi xác nhận tiếp nhận. Nếu chưa có tài khoản, nhập họ tên và đặt mật khẩu theo hướng dẫn."],
    ["Chọn cơ sở và thiết lập hồ sơ", "Đăng nhập EDUX và chọn đúng cơ sở nếu tài khoản quản lý nhiều cơ sở. Tại màn hình thiết lập, kiểm tra địa chỉ, email liên hệ và bổ sung thông tin cơ sở trước khi lưu."],
    ["Xem điều khoản và kích hoạt gói", "Vào Hồ sơ trường để xem gói và tình trạng dịch vụ. Nếu cơ sở đang chờ kích hoạt, chọn gói đủ hạn mức sinh viên và chu kỳ tháng hoặc năm. Đọc điều khoản, kiểm tra số tiền, chấp thuận rồi thanh toán trên PayOS. Quay lại Hồ sơ trường để kiểm tra trạng thái xác nhận."],
    ["Bắt đầu quản trị trên EDUX", "Khi dịch vụ đã hoạt động, dùng menu Người dùng để quản lý sinh viên và giảng viên, Học kỳ và Môn học để chuẩn bị danh mục, Lớp học để tạo lớp và phân công. Có thể xem Báo cáo, gửi Thông báo và liên hệ hỗ trợ trong Hồ sơ trường."],
  ];
  const agreement = includeDraft
    ? "Tệp đính kèm tóm tắt thông tin bàn giao, phạm vi quản trị và các điều kiện kích hoạt. Giá, chu kỳ, hạn mức và nội dung điều khoản được xác nhận khi chọn gói trên EDUX. Vào Hồ sơ trường để xem điều khoản đã chấp thuận và lịch sử giao dịch."
    : "Vào Hồ sơ trường để xem gói đang sử dụng, điều khoản đã chấp thuận và lịch sử giao dịch của cơ sở.";
  const support = "Nếu có sai sót về cơ sở hoặc email nhận lời mời, hãy liên hệ người đã mời bạn. Sau khi đăng nhập, bạn có thể gửi yêu cầu tại mục Hỗ trợ cơ sở trong Hồ sơ trường khi mục này khả dụng.";
  const ignored = "Nếu bạn không nhận ra lời mời này, hãy bỏ qua email và không chia sẻ liên kết.";

  const message = [
    "Kính gửi Quản trị viên cơ sở,",
    introduction,
    "",
    ...details.map(([label, value]) => `${label}: ${value}`),
    "",
    "Xác minh email và tiếp nhận quyền quản trị:",
    url,
    deadline,
    "",
    "Các bước bắt đầu sử dụng EDUX",
    ...steps.map(([title, copy], index) => `${index + 1}. ${title}: ${copy}`),
    "",
    "Thông tin hợp đồng và dịch vụ",
    agreement,
    "",
    support,
    ignored,
    "",
    "Trân trọng,",
    "Đội ngũ EDUX",
  ].join("\n");
  const html = `<!doctype html>
<html lang="vi">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="margin:0;padding:20px 12px;background:#fff7ed;color:#292524;font:16px/1.6 Arial,sans-serif">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:620px;margin:auto;background:#ffffff;border:1px solid #fed7aa">
  <tr><td style="padding:20px 24px;background:#9a3412;color:#ffffff">
    <p style="margin:0 0 4px;font-weight:bold">EDUX</p>
    <h1 style="margin:0;font-size:24px;line-height:1.3">Tiếp nhận quyền quản trị cơ sở</h1>
  </td></tr>
  <tr><td style="padding:24px">
    <p style="margin:0 0 12px">Kính gửi Quản trị viên cơ sở,</p>
    <p style="margin:0 0 16px">${escapeHtml(introduction)}</p>
    <dl style="padding:12px 16px;margin:0 0 20px;background:#fff7ed;border-left:3px solid #c2410c">
      ${details.map(([label, value]) => `<dt style="font-weight:bold">${escapeHtml(label)}</dt><dd style="margin:0 0 8px;overflow-wrap:anywhere">${escapeHtml(value)}</dd>`).join("")}
    </dl>
    <p style="margin:0 0 10px"><a href="${escapeHtml(url)}" style="display:inline-block;padding:12px 18px;background:#9a3412;color:#ffffff;text-decoration:none;font-weight:bold;border-radius:6px">Xác minh và tiếp nhận</a></p>
    <p style="margin:0 0 12px;font-size:14px">${escapeHtml(deadline)}</p>
    <p style="margin:0 0 22px;font-size:14px;overflow-wrap:anywhere;word-break:break-word">Nếu nút không mở được, sao chép liên kết này vào trình duyệt. <a href="${escapeHtml(url)}" style="color:#9a3412">${escapeHtml(url)}</a></p>
    <h2 style="font-size:19px;line-height:1.4;margin:0 0 8px">Các bước bắt đầu sử dụng EDUX</h2>
    <ol style="margin:0 0 20px;padding-left:22px">
      ${steps.map(([title, copy]) => `<li style="margin:0 0 10px"><strong>${escapeHtml(title)}</strong><br>${escapeHtml(copy)}</li>`).join("")}
    </ol>
    <h2 style="font-size:19px;line-height:1.4;margin:0 0 8px">Thông tin hợp đồng và dịch vụ</h2>
    <p style="margin:0 0 14px">${escapeHtml(agreement)}</p>
    <p style="margin:0 0 12px">${escapeHtml(support)}</p>
    <p style="margin:0 0 18px;font-size:14px;color:#57534e">${escapeHtml(ignored)}</p>
    <p style="margin:0">Trân trọng,<br><strong>Đội ngũ EDUX</strong></p>
  </td></tr>
</table>
</body></html>`;

  const draft = includeDraft ? [
    "EDUX",
    "DỰ THẢO HỢP ĐỒNG KHỞI TẠO VÀ QUẢN LÝ CƠ SỞ",
    "",
    `Mã tham chiếu hồ sơ: ${school.id}`,
    ...details.map(([label, value]) => `${label}: ${value}`),
    "",
    "1. Phạm vi bàn giao",
    introduction,
    "School Admin tiếp nhận hồ sơ và sử dụng các quyền được cấp để quản lý người dùng, học kỳ, môn học và lớp học thuộc cơ sở.",
    "",
    "2. Điều kiện tiếp nhận",
    "Xác minh email nhận lời mời, đăng nhập bằng tài khoản tương ứng và hoàn tất thông tin cơ sở.",
    "",
    "3. Gói dịch vụ và thanh toán",
    "Tên gói, hạn mức, giá và chu kỳ được hiển thị trên EDUX tại bước chọn gói. School Admin kiểm tra và chấp thuận phiên bản điều khoản hiển thị trước khi thanh toán qua PayOS.",
    "",
    "4. Kích hoạt, theo dõi và gia hạn",
    "EDUX ghi nhận thanh toán sau khi PayOS xác nhận. Trong Hồ sơ trường, School Admin có thể xem gói, hạn dùng, điều khoản đã chấp thuận, lịch sử thanh toán và các lựa chọn gia hạn hoặc nâng cấp.",
    "",
    "5. Liên hệ hỗ trợ",
    support,
    "",
    "Trạng thái hồ sơ: dự thảo bàn giao. Thông tin gói và thanh toán được xác nhận qua EDUX.",
  ].join("\r\n") : null;

  return {
    to: email,
    subject: deploymentConfirmation
      ? `[EDUX] Đã xác nhận cơ sở ${school.name} — Đăng nhập School Admin`
      : `[EDUX] Bàn giao quyền quản trị cơ sở ${school.name}`,
    message,
    html,
    ...(draft ? { attachments: [{
      filename: `EDUX-hop-dong-khoi-tao-${school.code}.txt`,
      content: Buffer.from(draft, "utf8").toString("base64"),
    }] } : {}),
  };
}

module.exports = { buildCampusInvitationEmail };
