import { useEffect, useState } from "react";
import { Alert, Button, Input, Modal, Radio, Spin } from "antd";
import { BookOpen, Heart, Images } from "lucide-react";
import type { ModelSettings, SettingsApi } from "../../../settings/shared/types";
import { useTranslation } from "../../i18n";
import { SettingsInput, SettingsSlider, SettingsSwitch } from "../../components/ui/SettingsControls";
import { StickerManagerModal } from "./StickerManagerModal";
import { Card } from "../../components/ui/Card";

type RuntimeSync = "off" | "local" | "llm";
type StickerSize = "small" | "standard" | "large";
type Values = { runtimeSync: RuntimeSync; stickerEnabled: boolean; stickerSize: StickerSize; stickerSimilarityThreshold: number; embeddingDimensions?: number };
type Notice = { type: "success" | "error" | "info"; text: string };
type ExtendedSettingsApi = SettingsApi & { getRerankerStatus?: () => Promise<{ light: boolean; standard: boolean }> };

const defaults: Values = { runtimeSync: "off", stickerEnabled: true, stickerSize: "standard", stickerSimilarityThreshold: 0.55 };

function settingsApi(): ExtendedSettingsApi | undefined {
  return window.settings as unknown as ExtendedSettingsApi | undefined;
}

function readValues(config: Partial<Values>): Values {
  return {
    runtimeSync: config.runtimeSync === "local" || config.runtimeSync === "llm" ? config.runtimeSync : "off",
    stickerEnabled: config.stickerEnabled !== false,
    stickerSize: config.stickerSize === "small" || config.stickerSize === "large" ? config.stickerSize : "standard",
    stickerSimilarityThreshold: typeof config.stickerSimilarityThreshold === "number" ? config.stickerSimilarityThreshold : 0.55,
    embeddingDimensions: typeof config.embeddingDimensions === "number" ? config.embeddingDimensions : undefined,
  };
}

export function KeqingSettingsPanel() {
  const { t } = useTranslation();
  const [values, setValues] = useState<Values>(defaults);
  const [memoryMode, setMemoryMode] = useState<ModelSettings["memoryMode"]>("vector");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [embeddingInstalled, setEmbeddingInstalled] = useState<boolean | null>(null);
  const [rerankerInstalled, setRerankerInstalled] = useState<boolean | null>(null);
  const [rerankerMode, setRerankerMode] = useState(() => localStorage.getItem("keqing.reranker.mode") === "none" ? "none" : "standard");
  const [addOpen, setAddOpen] = useState(false);
  const [stickerManagerOpen, setStickerManagerOpen] = useState(false);
  const [addBusy, setAddBusy] = useState(false);
  const [addError, setAddError] = useState("");
  const [pickedPath, setPickedPath] = useState("");
  const [stickerId, setStickerId] = useState("");
  const [stickerDescription, setStickerDescription] = useState("");
  const [stickerPhrases, setStickerPhrases] = useState("");

  useEffect(() => {
    let active = true;
    const api = settingsApi();
    if (!api) { setNotice({ type: "error", text: t("settingsPage.keqing.unavailable") }); setLoading(false); return; }
    void api.getConfig().then((config) => { if (active) { setValues(readValues(config)); setMemoryMode(config.memoryMode === "summary" || config.memoryMode === "wiki" || config.memoryMode === "off" ? config.memoryMode : "vector"); setLoading(false); } }).catch(() => { if (active) { setNotice({ type: "error", text: t("settingsPage.keqing.loadFailed") }); setLoading(false); } });
    void api.getRerankerStatus?.().then((status) => { if (active) setRerankerInstalled(status.standard); }).catch(() => {});
    const modelConfig = (window as Window & { modelConfig?: { getModelInstallStatus?: () => Promise<{ embedding?: { bgem3?: boolean } }> } }).modelConfig;
    void modelConfig?.getModelInstallStatus?.().then((status) => { if (active) setEmbeddingInstalled(Boolean(status.embedding?.bgem3)); }).catch(() => {});
    return () => { active = false; };
  }, [t]);

  function update<K extends keyof Values>(key: K, value: Values[K]) {
    setValues((current) => ({ ...current, [key]: value }));
    setNotice(null);
    if (key === "runtimeSync") settingsApi()?.previewRuntimeSync(value as RuntimeSync);
  }

  async function save() {
    const api = settingsApi();
    if (!api) return;
    setSaving(true);
    try {
      await api.saveConfig({ ...values, embeddingDimensions: values.embeddingDimensions && values.embeddingDimensions > 0 ? Math.min(65536, Math.round(values.embeddingDimensions)) : undefined });
      setNotice({ type: "success", text: t("settingsPage.keqing.saved") });
    } catch {
      try {
        const persisted = await api.getConfig();
        setValues(readValues(persisted));
      } catch { /* keep the current form if config reload also fails */ }
      setNotice({ type: "error", text: t("settingsPage.keqing.saveFailed") });
    }
    finally { setSaving(false); }
  }

  async function openStickerManager() {
    setStickerManagerOpen(true);
  }

  async function pickStickerFile() {
    try {
      const path = await settingsApi()?.stickerPickFile?.();
      if (!path) return;
      setPickedPath(path);
      if (!stickerId) setStickerId((path.split(/[\\/]/).pop() ?? "").replace(/\.[^.]+$/, "").replace(/[^a-zA-Z0-9_-]/g, ""));
    } catch { setAddError(t("settingsPage.keqing.pickFailed")); }
  }

  async function addSticker() {
    const api = settingsApi();
    const id = stickerId.trim();
    const description = stickerDescription.trim();
    const phrases = stickerPhrases.split("\n").map((part) => part.trim()).filter(Boolean);
    if (!pickedPath || !/^[a-zA-Z0-9_-]+$/.test(id) || !description || !phrases.length) {
      setAddError(t("settingsPage.keqing.stickerInvalid"));
      return;
    }
    if (!api?.stickerAdd) return;
    setAddError("");
    setAddBusy(true);
    try {
      const result = await api.stickerAdd({ sourcePath: pickedPath, id, description, phrases });
      if (result && typeof result === "object" && "ok" in result && result.ok === false) throw new Error("Sticker add failed");
      setAddOpen(false);
      setPickedPath(""); setStickerId(""); setStickerDescription(""); setStickerPhrases("");
      setNotice({ type: "success", text: t("settingsPage.keqing.stickerAdded") });
    } catch { setAddError(t("settingsPage.keqing.stickerAddFailed")); }
    finally { setAddBusy(false); }
  }

  function openStickerDialog() {
    setPickedPath("");
    setStickerId("");
    setStickerDescription("");
    setStickerPhrases("");
    setAddError("");
    setAddOpen(true);
  }

  async function selectReranker(mode: "standard" | "none") {
    const api = settingsApi();
    if (!api?.rerankerSetMode) return;
    try {
      const okay = await api.rerankerSetMode(mode);
      if (!okay) throw new Error("Reranker switch failed");
      localStorage.setItem("keqing.reranker.mode", mode);
      setRerankerMode(mode);
    } catch { setNotice({ type: "error", text: t("settingsPage.keqing.rerankerFailed") }); }
  }

  async function selectEmbedding() {
    const api = settingsApi();
    if (!api?.embeddingSetModel) return;
    try {
      const result = await api.embeddingSetModel("bgem3");
      if (!result.ok) throw new Error(result.error);
      localStorage.setItem("keqing.rag.model", "bgem3");
      setNotice({ type: "success", text: t("settingsPage.keqing.embeddingSelected") });
    } catch { setNotice({ type: "error", text: t("settingsPage.keqing.embeddingFailed") }); }
  }

  return <>
    <h1 data-settings-search-loading={loading}>{t("settingsPage.keqing.title")}</h1>
    <p className="cy-settings-intro">{t("settingsPage.keqing.description")}</p>
    {notice && <Alert className="cy-settings-alert" showIcon type={notice.type} title={notice.text} closable onClose={() => setNotice(null)} />}
    {loading ? <div className="cy-settings-loading"><Spin /></div> : <>
      <section className="cy-settings-section"><div className="cy-settings-section__heading"><h2 data-settings-search-id="settingsPage.keqing.runtimeTitle"><Heart size={18} />{t("settingsPage.keqing.runtimeTitle")}</h2><p>{t("settingsPage.keqing.runtimeDescription")}</p></div>
        <Card><div className="cy-settings-row cy-keqing-radio-row"><div className="cy-settings-row__copy"><strong data-settings-search-id="settingsPage.keqing.runtimeMode">{t("settingsPage.keqing.runtimeMode")}</strong><span>{t("settingsPage.keqing.runtimeHint")}</span></div><Radio.Group value={values.runtimeSync} optionType="button" buttonStyle="solid" onChange={(event) => update("runtimeSync", event.target.value as RuntimeSync)}><Radio.Button value="off">{t("settingsPage.keqing.off")}</Radio.Button><Radio.Button value="local">{t("settingsPage.keqing.local")}</Radio.Button><Radio.Button value="llm">{t("settingsPage.keqing.llm")}</Radio.Button></Radio.Group></div>{values.runtimeSync === "llm" && <div className="cy-settings-row cy-keqing-note">{t("settingsPage.keqing.llmCost")}</div>}</Card>
      </section>
      <section className="cy-settings-section"><div className="cy-settings-section__heading"><h2 data-settings-search-id="settingsPage.keqing.stickerTitle"><Images size={18} />{t("settingsPage.keqing.stickerTitle")}</h2><p>{t("settingsPage.keqing.stickerDescription")}</p></div>
        <Card><div className="cy-settings-row"><div className="cy-settings-row__copy"><strong data-settings-search-id="settingsPage.keqing.stickerEnabled">{t("settingsPage.keqing.stickerEnabled")}</strong><span>{t("settingsPage.keqing.stickerEnabledHint")}</span></div><SettingsSwitch ariaLabel={t("settingsPage.keqing.stickerEnabled")} checked={values.stickerEnabled} onChange={(checked) => update("stickerEnabled", checked)} /></div>
          <div className="cy-settings-row cy-keqing-radio-row"><div className="cy-settings-row__copy"><strong data-settings-search-id="settingsPage.keqing.stickerSize">{t("settingsPage.keqing.stickerSize")}</strong></div><Radio.Group value={values.stickerSize} optionType="button" buttonStyle="solid" onChange={(event) => update("stickerSize", event.target.value as StickerSize)}><Radio.Button value="small">{t("settingsPage.keqing.small")}</Radio.Button><Radio.Button value="standard">{t("settingsPage.keqing.standard")}</Radio.Button><Radio.Button value="large">{t("settingsPage.keqing.large")}</Radio.Button></Radio.Group></div>
          <div className="cy-settings-row"><div className="cy-settings-row__copy"><strong data-settings-search-id="settingsPage.keqing.threshold">{t("settingsPage.keqing.threshold")}</strong><span>{t("settingsPage.keqing.thresholdHint")}</span></div><div className="cy-settings-row__control cy-settings-slider"><SettingsSlider min={0.3} max={0.9} step={0.05} value={values.stickerSimilarityThreshold} ariaLabel={t("settingsPage.keqing.threshold")} onChange={(value) => update("stickerSimilarityThreshold", value)} /><span>{values.stickerSimilarityThreshold.toFixed(2)}</span></div></div>
          <div className="cy-settings-row cy-keqing-actions"><Button onClick={() => void openStickerManager()}>{t("settingsPage.keqing.manageStickers")}</Button><Button onClick={openStickerDialog}>{t("settingsPage.keqing.addSticker")}</Button></div>
        </Card>
      </section>
      {memoryMode === "vector" && <section className="cy-settings-section"><div className="cy-settings-section__heading"><h2 data-settings-search-id="settingsPage.keqing.retrievalTitle"><BookOpen size={18} />{t("settingsPage.keqing.retrievalTitle")}</h2><p>{t("settingsPage.keqing.retrievalDescription")}</p></div>
        <Card>
            <div className="cy-settings-row"><div className="cy-settings-row__copy"><strong data-settings-search-id="settingsPage.keqing.embeddingModel">{t("settingsPage.keqing.embeddingModel")}</strong><span>{t("settingsPage.keqing.embeddingHint")}</span></div><Button className="cy-keqing-model-choice" onClick={() => void selectEmbedding()}>BGE-M3 · {embeddingInstalled === null ? t("settingsPage.keqing.unknown") : embeddingInstalled ? t("settingsPage.keqing.installed") : t("settingsPage.keqing.notInstalled")}</Button></div>
            <div className="cy-settings-row"><div className="cy-settings-row__copy"><strong data-settings-search-id="settingsPage.keqing.embeddingDimensions">{t("settingsPage.keqing.embeddingDimensions")}</strong><span>{t("settingsPage.keqing.embeddingDimensionsHint")}</span></div><SettingsInput className="cy-keqing-dimensions" type="number" min={1} max={65536} value={values.embeddingDimensions ?? ""} placeholder={t("settingsPage.keqing.autoDetect")} aria-label={t("settingsPage.keqing.embeddingDimensions")} onChange={(event) => update("embeddingDimensions", event.target.value ? Number(event.target.value) : undefined)} /></div>
            <div className="cy-settings-row cy-keqing-radio-row"><div className="cy-settings-row__copy"><strong data-settings-search-id="settingsPage.keqing.reranker">{t("settingsPage.keqing.reranker")}</strong><span>{rerankerInstalled === null ? t("settingsPage.keqing.unknown") : rerankerInstalled ? t("settingsPage.keqing.installed") : t("settingsPage.keqing.notInstalled")}</span></div><Radio.Group value={rerankerMode} optionType="button" buttonStyle="solid" onChange={(event) => void selectReranker(event.target.value as "standard" | "none")}><Radio.Button value="standard">bge-reranker-base</Radio.Button><Radio.Button value="none">{t("settingsPage.keqing.off")}</Radio.Button></Radio.Group></div>
        </Card>
      </section>}
      <div className="cy-settings-form-footer"><Button type="primary" loading={saving} onClick={() => void save()}>{t("settingsPage.keqing.save")}</Button></div>
    </>}
    <Modal className="cy-settings-theme-modal" open={addOpen} title={t("settingsPage.keqing.addSticker")} okText={t("settingsPage.keqing.add")} cancelText={t("settingsPage.keqing.cancel")} okButtonProps={{ loading: addBusy }} onOk={() => void addSticker()} onCancel={() => setAddOpen(false)} destroyOnHidden><div className="cy-keqing-sticker-form">{addError && <Alert type="error" showIcon title={addError} />}<label><span>{t("settingsPage.keqing.stickerFile")}</span><div className="cy-keqing-sticker-file"><Button onClick={() => void pickStickerFile()}>{t("settingsPage.keqing.chooseFile")}</Button><span>{pickedPath.split(/[\\/]/).pop() || t("settingsPage.keqing.noFile")}</span></div></label><label><span>{t("settingsPage.keqing.stickerId")}</span><SettingsInput value={stickerId} onChange={(event) => setStickerId(event.target.value)} /></label><label><span>{t("settingsPage.keqing.stickerDescriptionField")}</span><SettingsInput value={stickerDescription} onChange={(event) => setStickerDescription(event.target.value)} /></label><label><span>{t("settingsPage.keqing.stickerPhrases")}</span><Input.TextArea rows={3} value={stickerPhrases} onChange={(event) => setStickerPhrases(event.target.value)} /></label></div></Modal>
    <StickerManagerModal open={stickerManagerOpen} onClose={() => setStickerManagerOpen(false)} />
  </>;
}
