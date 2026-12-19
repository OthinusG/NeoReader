import { FilePlus2, FileText, Loader2, Settings2 } from "lucide-react";
import type { Document } from "@neoread/core";
import { Button } from "@neoread/ui/components/button";
import { t } from "./i18n";

export function ReaderEmpty({
  loading,
  error,
  busy,
  recent,
  onOpen,
  onOpenDocument,
  onSettings,
}: {
  loading: boolean;
  error: string;
  busy: boolean;
  recent: Document[];
  onOpen: () => void;
  onOpenDocument: (doc: Document) => void;
  onSettings: () => void;
}) {
  return (
    <div className="reader-empty">
      <div className="window-top-drag" aria-hidden="true" />
      <header className="reader-empty-header">
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t("设置")}
          title={t("设置")}
          onClick={onSettings}
        >
          <Settings2 />
        </Button>
      </header>
      <main className="reader-empty-main">
        {loading ? (
          <div className="reader-empty-loading" role="status">
            <Loader2 className="animate-spin text-muted-foreground" />
            <p>{t("正在打开…")}</p>
          </div>
        ) : error ? (
          <div className="reader-empty-error" role="alert">
            <h1>{t("无法打开 NeoRead")}</h1>
            <p>{error}</p>
            <Button variant="outline" onClick={() => location.reload()}>
              {t("重新加载")}
            </Button>
          </div>
        ) : (
          <>
            <Button
              size="lg"
              className="reader-empty-open"
              disabled={busy}
              onClick={onOpen}
            >
              {busy ? <Loader2 className="animate-spin" /> : <FilePlus2 />}
              {busy ? t("导入中…") : t("打开 PDF")}
            </Button>
            {recent.length > 0 && (
              <section
                className="reader-empty-recent"
                aria-label={t("最近阅读")}
              >
                <h2>{t("最近阅读")}</h2>
                <ul>
                  {recent.map((doc) => (
                    <li key={doc.id}>
                      <button
                        type="button"
                        title={doc.title}
                        onClick={() => onOpenDocument(doc)}
                      >
                        <FileText aria-hidden="true" />
                        <span>{doc.title}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </>
        )}
      </main>
    </div>
  );
}
