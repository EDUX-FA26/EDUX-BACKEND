# EDUX Private SaaS cho hệ thống cơ sở FPT

## 1. Luồng nghiệp vụ

Khi tạo cơ sở mới, Superadmin nhập email người đại diện và quy mô sinh viên dự kiến. EDUX gửi thông tin cơ sở, thỏa thuận và liên kết `/verify-campus`. Đại diện xác nhận thông tin và đồng ý triển khai ngay trên trang công khai. EDUX gửi lời mời School Admin vào chính email đó, cho phép đăng nhập, hoàn thiện hồ sơ và chọn gói theo quy mô sinh viên. Superadmin nhận thông báo và có thể phân công Manager phụ trách.

Chạy lần lượt `sql/20261212_campus_student_capacity.sql`, `sql/20261214_campus_verification.sql`, `sql/20261214_campus_verification_audit_actor.sql` và `sql/20261214_automatic_school_admin_invitation.sql` sau migration đa cơ sở. Migration mới bổ sung hồ sơ xác nhận cho cơ sở tạo theo luồng mới. Cơ sở tạo trước migration tiếp tục đi theo trạng thái triển khai hiện có.

| Trước thay đổi | Sau thay đổi |
| --- | --- |
| Đăng ký công khai tạo hồ sơ trường và đơn thanh toán | Superadmin tạo hoặc duyệt bản ghi cơ sở FPT từ bảng `schools` |
| Manager tạo tenant trống và xem danh sách toàn nền tảng | Manager chỉ được xem và thao tác trên cơ sở đang được phân công |
| Mỗi gói dùng giá và hạn mức hiện tại của danh mục | Mỗi đơn lưu giá, chu kỳ, hạn mức, thời hạn và phiên bản điều khoản đã chấp thuận |
| Thanh toán đăng ký có thể cấp cơ sở mới | PayOS xác nhận đơn trên cơ sở đã tồn tại. Đơn công khai đã phát hành trước đây được đối soát theo luồng cũ |

1. Superadmin quản lý danh mục cơ sở, gói và điều khoản. Phân công một Manager đang hoạt động cho từng cơ sở. Điều chuyển ghi lịch sử và chuyển phạm vi truy cập sang Manager mới.
2. Manager có thể cập nhật liên hệ, đề xuất gói, xử lý yêu cầu nâng cấp và gửi thông báo đến School Admin trong cơ sở được phân công. Nếu thư tự động lỗi hoặc cơ sở đã được xác nhận trước thay đổi, Superadmin dùng Gửi email xác nhận trên cơ sở đó để gửi lời mời đến đúng email chính.
3. School Admin mở liên kết, đăng nhập bằng tài khoản đã có hoặc đặt mật khẩu cho tài khoản mới. Hệ thống tạo membership cho cơ sở được mời. Tại tài khoản quản lý nhiều cơ sở, School Admin chọn cơ sở cần thao tác.
4. School Admin hoàn tất hồ sơ, đọc điều khoản theo phiên bản và chọn chu kỳ thanh toán. Gói đề xuất được ưu tiên khi đáp ứng hạn mức. Các lần sau hỗ trợ gia hạn và nâng cấp theo hạn mức.
5. Backend nhận webhook đã xác thực hoặc tra cứu với PayOS, đối chiếu mã đơn, mã link và tiền, rồi cập nhật subscription và thông báo trong một giao dịch cơ sở dữ liệu. Gửi lại xác nhận đã xử lý không cộng thêm thời hạn. Lệnh khóa hoặc đình chỉ vẫn có hiệu lực sau khi thanh toán.

Các trang học vụ, form mặc định, import/export học vụ, AI, xác thực và luồng hoàn tiền hiện hành dùng lại mã đang có. Phần thay đổi với học vụ là kiểm tra quyền vào cơ sở ở Backend và Web. Quyền duyệt/thực hiện hoàn tiền ở Superadmin.

## 2. Backend

| Nhóm API | Thay đổi |
| --- | --- |
| `/api/platform/schools` | GET lọc theo phân công đối với Manager. POST tạo cơ sở do Superadmin thực hiện |
| `POST /api/platform/schools/:schoolId/deployment-verification` | Superadmin gửi lại xác minh triển khai và thu hồi token cũ |
| `POST /api/public/campus-verification/preview`, `POST /api/public/campus-verification/confirm` | Kiểm tra liên kết và ghi nhận đồng ý triển khai theo phiên bản thỏa thuận. Không yêu cầu phiên đăng nhập |
| `PATCH /api/platform/schools/:schoolId` | Cập nhật danh mục cơ sở do Superadmin thực hiện |
| `PUT /api/platform/schools/:schoolId/manager`, `GET .../assignments` | Phân công, điều chuyển, duyệt bản ghi hiện hữu và xem lịch sử |
| `POST .../initialize`, `PATCH .../contact`, `PATCH .../proposal` | Khởi tạo, cập nhật liên hệ và đề xuất gói trên cơ sở được giao |
| `POST .../invitations` | Gửi lời mời, thu hồi token chưa dùng khi gửi lại, trả trạng thái gửi email |
| `GET/POST /api/platform/plans/:planId/terms` | Xem lịch sử và công bố phiên bản mới |
| `/api/platform/overview`, `/subscriptions`, `/transactions`, `/refunds`, `/notifications/broadcast` | Các truy vấn và thao tác Manager giới hạn theo cơ sở. Export dùng cùng API danh sách |
| `GET/POST /api/public/campus-invitations`, `POST /api/schools/invitations/accept` | Kiểm tra token, thiết lập tài khoản mới hoặc xác nhận tài khoản cũ qua phiên đăng nhập |
| `/api/schools/setup`, `/context`, `/billing/plans`, `/billing/checkout`, `/billing/status/:orderCode` | Thiết lập theo membership, báo quyền học vụ, hiển thị điều khoản, tạo và tra cứu đơn theo cơ sở |
| `/api/schools/support`, `/api/platform/schools/:schoolId/support` | School Admin gửi yêu cầu. Manager xem và phản hồi trong phạm vi được giao |
| `/api/payments/webhook`, `/api/payments/payos/webhook` | Lối vào webhook giữ nguyên. Kiểm tra chữ ký, loại đơn, tiền và trạng thái đã xử lý |
| `POST /api/public/registrations`, `POST /api/public/registrations/:id/checkout`, `POST /api/payments/checkout` | Trả HTTP 410 |
| `GET /api/payments/status/:orderCode` | Gỡ endpoint công khai. Tra cứu qua API của cơ sở hoặc token theo dõi đăng ký cũ |

Mã mới nằm ở `src/modules/platform/campus.service.js`, migration và bài test tích hợp. Các file điều chỉnh nằm trong `src/modules/platform`, `src/modules/schools`, `src/modules/payments`, `src/modules/public-registration`, bulk insert thông báo, middleware phân quyền và kiểm tra kết nối Socket.IO. Hàm tạo checkout công khai và controller tra cứu đơn công khai đã được gỡ.

## 3. Frontend

- Superadmin có mục **Cơ sở FPT** ở `/superadmin/campuses` và nút **Điều khoản** ở `/superadmin/plans`. Trang dùng lại layout, theme và ngôn ngữ của EDUX.
- `/manager/schools` thay màn hình tenant trống bằng danh sách cơ sở được giao, trạng thái bàn giao, cài đặt liên hệ, đề xuất, gửi lời mời và hỗ trợ. Dashboard, hợp đồng, giao dịch, biểu đồ và export dùng các API đã giới hạn quyền. Màn hình gửi thông báo yêu cầu chọn cơ sở.
- `/verify-campus` xử lý xác nhận triển khai. Token nằm trong fragment của liên kết email và được gửi trong JSON. `/onboarding` tiếp nhận lời mời tài khoản do EDUX gửi sau khi xác nhận triển khai. `/admin/school-setup` thu thập hồ sơ. `/admin/profile` hiển thị Manager, gói, phí, điều khoản, lịch sử giao dịch và hỗ trợ.
- Route guard và sidebar đọc quyền học vụ từ school context. Trước kích hoạt, cơ sở vẫn truy cập được cấu hình, thanh toán và hỗ trợ theo role. `/register-school` chuyển về đăng nhập. Đường cũ xem giao dịch và kích hoạt tài khoản đã thanh toán vẫn có thể dùng.
- Thành phần mới gồm `CampusManagementPage`, `CampusInvitationPage`, `PlanTermsPanel` và `CampusSupportPanel`. Hai trang cũ `ManagerSchoolsPage` và `SchoolRegistrationPage` đã được thay thế. Cấu trúc thông tin trên các trang học vụ giữ theo từng role.

## 4. Database

Trước thay đổi, `platform_admins` và `schools` không liên kết qua một phân công rõ ràng. `school_subscriptions` dùng giá đã lưu nhưng đọc hạn mức từ `subscription_plans`. `payment_transactions` tham chiếu trường và subscription.

```mermaid
erDiagram
  USERS ||--o| PLATFORM_ADMINS : holds
  USERS ||--o{ SCHOOL_MEMBERSHIPS : joins
  SCHOOLS ||--o{ SCHOOL_MEMBERSHIPS : has
  SCHOOLS ||--o{ SCHOOL_INVITATIONS : issues
  SCHOOLS ||--o| SCHOOL_REGISTRATIONS : registers
  SCHOOLS ||--o{ SCHOOL_SUBSCRIPTIONS : uses
  SUBSCRIPTION_PLANS ||--o{ SCHOOL_SUBSCRIPTIONS : defines
  SCHOOL_SUBSCRIPTIONS |o--o{ PAYMENT_TRANSACTIONS : pays
```

Quan hệ sau thay đổi.

```mermaid
erDiagram
  USERS ||--o{ SCHOOL_MEMBERSHIPS : joins
  SCHOOLS ||--o{ SCHOOL_MEMBERSHIPS : has
  SCHOOLS ||--o{ SCHOOL_INVITATIONS : issues
  SCHOOLS ||--o{ SCHOOL_MANAGER_ASSIGNMENTS : assigns
  PLATFORM_ADMINS ||--o{ SCHOOL_MANAGER_ASSIGNMENTS : manages
  SCHOOLS ||--o{ CAMPUS_SUPPORT_REQUESTS : opens
  SUBSCRIPTION_PLANS ||--o{ PLAN_TERMS : publishes
  SCHOOLS ||--o{ SERVICE_TERMS_ACCEPTANCES : accepts
  PLAN_TERMS ||--o{ SERVICE_TERMS_ACCEPTANCES : versions
  SERVICE_TERMS_ACCEPTANCES |o--o| PAYMENT_TRANSACTIONS : authorizes
  SERVICE_TERMS_ACCEPTANCES |o--o{ SCHOOL_SUBSCRIPTIONS : applies
  SCHOOLS ||--o{ SCHOOL_SUBSCRIPTIONS : uses
  SCHOOLS ||--o{ PAYMENT_TRANSACTIONS : pays
```

Migration [20261212_private_campus.sql](../sql/20261212_private_campus.sql) bổ sung cờ duyệt FPT, yêu cầu kích hoạt, thời điểm khởi tạo và gói đề xuất trên `schools`. Index có điều kiện giữ một Manager hiện hành cho mỗi cơ sở. Điều khoản có phiên bản duy nhất theo gói và trigger bảo vệ bản đã công bố, đã chấp thuận. Đơn mới có mã riêng từ sequence, liên kết một lần chấp thuận. Subscription lưu hạn mức đã mua.

Backfill ghi hạn mức đang áp dụng cho subscription cũ đang hoạt động. Các trường cũ giữ nguyên ID, membership và subscription. Superadmin xác minh và phân công thủ công các trường FPT hiện hữu. Giá gói, danh sách cơ sở và nội dung điều khoản lấy từ cấu hình đã được phê duyệt.

Khi rollback, dùng bản sao database hoặc point-in-time restore và cặp phiên bản Backend/Frontend tương ứng. Trước khi phục hồi cần đối soát các đơn đã phát hành sau khi mở luồng mới và lưu dữ liệu thanh toán, điều khoản, assignment. Không chạy lại các migration cũ thay đổi giá hoặc seed gói trên dữ liệu đang sử dụng.

## 5. Chạy và kiểm tra trên dev

1. Dùng database dev có các migration SaaS, identity, notifications, payment và quota hiện hành. Chạy file `20261212_private_campus.sql` rồi khởi động Backend bằng `npm start` và Frontend bằng `npm run dev`.
2. Đăng nhập Superadmin. Tạo cơ sở thử nghiệm hoặc duyệt bản ghi FPT đã xác minh. Công bố điều khoản trên gói muốn dùng rồi phân công Manager.
3. Mở email xác nhận, chấp thuận thỏa thuận rồi kiểm tra lời mời School Admin trong cùng hộp thư. School Admin mở lời mời, đăng nhập, thiết lập và xem đơn thử nghiệm. Dùng tài khoản Manager được phân công để kiểm tra thông báo, gửi đề xuất và phản hồi yêu cầu cơ sở.
4. Cấu hình `CLIENT_URL` theo frontend dev và đăng ký webhook tới route hiện có của Backend dev. Chỉ thử thanh toán khi kênh PayOS thử nghiệm và địa chỉ nhận webhook đã được xác nhận. [Tài liệu API payOS](https://payos.vn/docs/api/).

| Kiểm tra | Kết quả |
| --- | --- |
| Backend `npm test` và luồng học vụ/AI trong bộ hiện có | 33 PASS |
| Test bổ sung cho tenant context, module và hạn mức | 17 PASS |
| Frontend `npm run build` | PASS, Vite báo kích thước chunk |
| Luồng ba vai trò HTTP trên PostgreSQL 15 cô lập | PASS. Bao gồm luồng lời mời của tài khoản mới/cũ, từ chối ngoài phạm vi, webhook sai chữ ký/sai tiền, callback lặp, gia hạn, nâng cấp và đơn công khai đã phát hành |
| Email thật, tạo link PayOS trên merchant, webhook Internet, kiểm thử giao diện tương tác | NOT RUN |

Bài test PostgreSQL chỉ nhận `CAMPUS_TEST_DATABASE_URL` trỏ đến database rỗng `edux_campus_test` trên loopback. Test chạy migration hai lần, sử dụng JWT và bộ xác thực chữ ký PayOS thật với khóa thử. Tạo link, lấy dữ liệu PayOS và gửi email được giả lập.

Trước khi triển khai, kiểm tra bí danh cơ sở và danh sách Manager trên bản sao Neon dev. Tình huống PayOS đã tạo link nhưng request bị gián đoạn cần tra cứu đơn nội bộ đã lưu trước khi phát hành đơn thay thế. Việc xác nhận SMTP, merchant và DNS webhook phải thực hiện trên môi trường tích hợp.

## 6. Git

Hai nhánh local dùng tên `feature/fpt-multi-campus-refactor`. Base Backend là `e594e100dc307290cac31d3d28d9e7fec3e22d44`. Base Frontend là `54813d1a42464e85aba8b605254b753f7eb55112`. Tại thời điểm bàn giao, các thay đổi nằm trong working tree, chưa có commit mới, push, pull request hay triển khai production.
