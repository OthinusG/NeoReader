import { t } from "./i18n";
import { useEffect, useState } from "react";
import { api, type QoderCLIStatus } from "@neoread/api";
import { Button } from "@neoread/ui/components/button";
import { Input } from "@neoread/ui/components/input";
import {
  ChevronLeft,
  CircleCheck,
  LoaderCircle,
  RefreshCw,
  TriangleAlert,
} from "lucide-react";
import { copyText } from "./chat/clipboard";
import { CopyButton } from "./CopyButton";
import { ProviderIcon } from "./ProviderIdentity";
import type { Provider } from "@neoread/core";

export function QoderConnectionPanel({
  provider,
  configuredPath,
  onBack,
  onSavePath,
  onRefresh,
}: {
  provider?: Provider;
  configuredPath: string;
  onBack: () => void;
  onSavePath: (value: string) => Promise<boolean>;
  onRefresh: () => void | Promise<void>;
}) {
  const [status, setStatus] = useState<QoderCLIStatus | null>(null);
  const [path, setPath] = useState(configuredPath);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const load = async () => {
    try {
      setStatus(await api.qoderCLI());
    } catch {
      setStatus(null);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);
  useEffect(() => {
    setPath(configuredPath);
  }, [configuredPath]);

  const save = async (value: string) => {
    setSaving(true);
    try {
      if (await onSavePath(value)) {
        await load();
        await onRefresh();
      }
    } finally {
      setSaving(false);
    }
  };
  const refresh = async () => {
    setLoading(true);
    await Promise.all([load(), onRefresh()]);
  };

  const installed = status?.installed ?? provider?.installed ?? false;
  const connected = provider?.authenticated ?? false;
  const state = loading
    ? t("正在检测")
    : connected
      ? t("已连接")
      : installed
        ? t("未检测")
        : t("未安装");
  const changed = path.trim() !== configuredPath.trim();

  return (
    <div>
      <div className="flex items-center gap-2 border-b px-3 py-3">
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t("返回 Agent 设置")}
          onClick={onBack}
        >
          <ChevronLeft />
        </Button>
        <ProviderIcon provider="qoder" size={24} />
        <h3 className="min-w-0 truncate text-sm font-medium">
          Qoder CN CLI
        </h3>
        <span className="ml-auto pr-2 text-xs text-muted-foreground">
          {state}
        </span>
      </div>
      <div className="space-y-4 p-5">
        {loading ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <LoaderCircle className="size-4 animate-spin" />
            {t("正在检测 Qoder CN CLI")}
          </p>
        ) : installed ? (
          <div className="space-y-1 text-sm">
            <p className="flex items-center gap-2">
              <CircleCheck className="size-4 text-muted-foreground" />
              {t("已找到 Qoder CN CLI")}
              {status?.version && (
                <span className="text-muted-foreground">
                  {status.version}
                </span>
              )}
            </p>
            {status?.path && (
              <p
                className="truncate font-mono text-xs text-muted-foreground"
                title={status.path}
              >
                {status.path}
              </p>
            )}
          </div>
        ) : (
          <p
            role="alert"
            className="flex items-start gap-2 text-sm text-destructive"
          >
            <TriangleAlert className="mt-0.5 size-4 shrink-0" />
            <span className="min-w-0 break-words">
              {status?.message ||
                t("未找到 Qoder CN CLI，请安装或在下方填写可执行文件路径")}
            </span>
          </p>
        )}
        {status?.message && installed && (
          <p className="text-xs text-muted-foreground">{status.message}</p>
        )}
        {!connected && installed && (
          <div className="space-y-1.5 rounded-xl bg-muted/50 p-4 text-sm">
            <p className="font-medium">{t("登录 Qoder CN CLI")}</p>
            <p className="text-xs text-muted-foreground">
              {t(
                "在终端运行以下命令完成登录。NeoRead 复用已有登录状态，不读取或保存 Qoder 凭据。",
              )}
            </p>
            <div className="flex min-w-0 items-center gap-2">
              <code className="min-w-0 flex-1 rounded-md border bg-background px-2 py-1.5 font-mono text-xs select-all">
                qodercn login
              </code>
              <CopyButton
                label={t("复制登录命令")}
                size="icon-sm"
                variant="outline"
                onCopy={() => copyText("qodercn login")}
              />
            </div>
          </div>
        )}
        <div className="space-y-2">
          <label htmlFor="qoder-cli-path" className="text-sm font-medium">
            {t("CLI 路径")}
          </label>
          <p className="text-xs text-muted-foreground">
            {t("留空时自动探测常见安装位置。")}
          </p>
          <div className="flex min-w-0 items-center gap-2">
            <Input
              id="qoder-cli-path"
              value={path}
              disabled={saving}
              onChange={(event) => setPath(event.target.value)}
              placeholder={t("自动检测")}
              autoComplete="off"
              spellCheck={false}
            />
            <Button
              variant="outline"
              disabled={saving || !changed}
              onClick={() => void save(path.trim())}
            >
              {t("保存")}
            </Button>
          </div>
          {configuredPath && (
            <Button
              variant="ghost"
              size="sm"
              disabled={saving}
              onClick={() => void save("")}
            >
              {t("恢复自动检测")}
            </Button>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            disabled={loading || saving}
            onClick={() => void refresh()}
          >
            <RefreshCw className={loading ? "animate-spin" : ""} />
            {t("重新检测")}
          </Button>
        </div>
      </div>
    </div>
  );
}
