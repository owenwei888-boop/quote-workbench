import { PageHeader } from '../components/ui';
import { SmtpSettingsForm } from '../components/SmtpSettingsForm';

export default function MyEmail() {
  return (
    <div className="space-y-5">
      <PageHeader
        eyebrow="个人设置"
        title="个人邮箱"
        description="绑定你自己的发件邮箱；在消息中心回复客户邮件时，会通过你的邮箱实际发出，客户回信进入你的邮箱。"
      />
      <SmtpSettingsForm endpoint="/api/me/email" personal />
    </div>
  );
}

