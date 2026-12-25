import { ArrowLeft } from "lucide-react";
import { t } from "../i18n";

export function EPUBLinkReturn({ onBack }: { onBack: () => void }) {
  return (
    <button
      type="button"
      className="epub-link-return"
      aria-label={t("返回上一位置")}
      title={t("返回上一位置")}
      onClick={onBack}
    >
      <ArrowLeft aria-hidden="true" />
      {t("返回")}
    </button>
  );
}
