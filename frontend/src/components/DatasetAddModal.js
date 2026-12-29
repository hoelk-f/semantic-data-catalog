import { uploadNewFile, publicationError, shareUploadedModel, unsharedModelMessage } from "../datasetPublication";
import React, { useState, useEffect } from 'react';
import { session } from "../solidSession";
import CatalogModal from "./CatalogModal";
import {DatasetFields, MediaTypeFields, RequiredHeading, useDatasetForm, useMediaTypes} from "./DatasetFormFields";
import {RequiredHint} from "./RequiredField";
import {resourceName} from "../datasetMediaType";
import {CatalogMetadataFields} from "./CatalogMetadata";
import {metadataIssues, metadataLabel, metadataSelection} from "../catalogMetadata";
import { useI18n } from "../i18n";
import { currentDataVisibility, assertRestrictedUploadFolder, ensurePublicReadOnlyResourceAccess, writableCatalogContext, createDataset, createDatasetSeries, ensureCatalogStructure, loadAggregatedDatasets, validateSeriesContainer, validateSeriesMembers } from "../solidCatalog";
import {
  getSolidDataset,
  getThing,
  getStringNoLocale,
  getUrl,
  getUrlAll,
  createContainerAt
} from "@inrupt/solid-client";
import { FOAF, VCARD } from "@inrupt/vocab-common-rdf";
import PodContainerPicker from "./PodContainerPicker";
import PodResourcePicker, { isTtlResource } from "./PodResourcePicker";

const DatasetAddModal = ({ onClose, fetchDatasets }) => {
  const { t, language } = useI18n();
  const {themeTagsRef, validate, bodyProps, feedback} = useDatasetForm();
  // A test deployment can seed a fresh draft for one authenticated presenter.
  const preset = globalThis.window?._env_?.CATALOG_DATASET_DEMO;
  const demo = session.info.isLoggedIn && preset?.webId && session.info.webId === preset.webId ? preset : null;
  const [newDataset, setNewDataset] = useState({
    title: demo?.title || '',
    description: demo?.description || '',
    issued: demo?.issued || '',
    modified: '',
    publisher: '',
    contact_point: '',
    access_url_semantic_model: '',
    distribution_access_type: 'download',
    theme: demo?.theme || '',
    is_public: false
  });

  const [loading, setLoading] = useState(false);
  const [datasetSource, setDatasetSource] = useState(demo?.dataFolder ? "pod" : "upload");
  const [modelSource, setModelSource] = useState(demo?.modelFolder ? "pod" : "upload");
  const [datasetUpload, setDatasetUpload] = useState({ files: [], urls: [], error: "" });
  const [modelUpload, setModelUpload] = useState({ file: null, url: "", error: "" });
  const [selectedDatasetUrls, setSelectedDatasetUrls] = useState([]);
  const [externalDatasetLinks, setExternalDatasetLinks] = useState([""]);
  const showSemanticModel = true;

  // Use shared Solid session from solidSession.js
  const [solidUserName, setSolidUserName] = useState('');
  const [solidUserPhoto, setSolidUserPhoto] = useState('');
  const [webId, setWebId] = useState('');
  const [datasetUploadPath, setDatasetUploadPath] = useState("/");
  const [modelUploadPath, setModelUploadPath] = useState("/");
  const [existingDatasets, setExistingDatasets] = useState([]);
  const datasetUploadFiles = datasetUpload.files || [];
  const externalDatasetUrls = Array.from(new Set(
    (externalDatasetLinks || []).map((url) => url.trim()).filter(Boolean)
  ));
  const sources = datasetSource === "upload" ? datasetUploadFiles
    : datasetSource === "pod" ? selectedDatasetUrls : externalDatasetUrls;
  const isAutomaticSeries = sources.length > 1;
  const mediaTypes = useMediaTypes(sources, {existingDatasets});
  const requiresPublicAccess = datasetSource === "external";

  useEffect(() => {
    if (!requiresPublicAccess || newDataset.is_public) return;
    setNewDataset(prev => ({ ...prev, is_public: true }));
  }, [requiresPublicAccess, newDataset.is_public]);

  useEffect(() => {
    const fetchSolidProfile = async () => {
      if (!session.info.isLoggedIn || !session.info.webId) return;

      try {
        const profileDataset = await getSolidDataset(session.info.webId, { fetch: session.fetch });
        const profile = getThing(profileDataset, session.info.webId);

        const name = getStringNoLocale(profile, FOAF.name)?.trim() || getStringNoLocale(profile, VCARD.fn)?.trim() || "";
        const emailNodes = getUrlAll(profile, VCARD.hasEmail);
        let email = "";

        if (emailNodes.length > 0) {
          const emailThing = getThing(profileDataset, emailNodes[0]);
          const mailto = getUrl(emailThing, VCARD.value);
          if (mailto?.startsWith("mailto:")) {
            email = mailto.replace("mailto:", "");
          }
        }

        setSolidUserName(name);
        setWebId(session.info.webId);
        setNewDataset(prev => ({
          ...prev,
          publisher: name,
          contact_point: email,
          webid: session.info.webId
        }));

        const photoRef = getUrl(profile, VCARD.hasPhoto) || getUrl(profile, FOAF.img);
        let photoUrl = "";
        if (photoRef) {
          try {
            const res = await session.fetch(photoRef);
            if (res.ok) {
              const blob = await res.blob();
              photoUrl = URL.createObjectURL(blob);
            } else {
              photoUrl = photoRef;
            }
          } catch (err) {
            photoUrl = photoRef;
          }
        }
        setSolidUserPhoto(photoUrl);
      } catch (err) {
        console.error("Failed to read pod profile:", err);
      }
    };

    const loadExistingDatasets = async () => {
      if (!session.info.isLoggedIn || !session.info.webId) return;
      try {
        const { datasets } = await loadAggregatedDatasets(session);
        const own = (datasets || []).filter(
          (item) =>
            item.webid === session.info.webId &&
            item.datasetType !== "series" &&
            Boolean(item.datasetUrl)
        );
        setExistingDatasets(own);
      } catch (err) {
        console.error("Failed to load existing datasets:", err);
      }
    };

    fetchSolidProfile();
    loadExistingDatasets();
  }, [session]);

  const uniqueUrls = (urls) => Array.from(new Set((urls || []).filter(Boolean)));

  const getDatasetTitleFromUrl = (url) => {
    const fileName = resourceName(url) || "Dataset";
    return fileName.replace(/\.[^.]+$/, "") || fileName || "Dataset";
  };

  const findExistingDatasetForResource = (resourceUrl) =>
    existingDatasets.find((item) => item.access_url_dataset === resourceUrl);

  const handleInputChange = ({target: {name, value}}) => {
    setNewDataset(prev => ({ ...prev, [name]: value }));
  };

  const handleDatasetSourceChange = (next) => {
    setDatasetSource(next);
    setSelectedDatasetUrls([]);
    if (next !== "upload") {
      setDatasetUpload({ files: [], urls: [], error: "" });
    }
    if (next !== "external") {
      setExternalDatasetLinks([""]);
    }
    setNewDataset(prev => ({
      ...prev,
      distribution_access_type: "download",
      is_public: next === "external",
    }));
  };

  const handleModelSourceChange = (next) => {
    setModelSource(next);
    if (next !== "upload") {
      setModelUpload({ file: null, url: "", error: "" });
    }
    setNewDataset(prev => ({
      ...prev,
      access_url_semantic_model: "",
    }));
  };

  const normalizeUploadPath = (value, fallback = "/") => {
    if (!value) return fallback;
    let path = value.trim();
    if (!path.startsWith("/")) path = `/${path}`;
    if (!path.endsWith("/")) path = `${path}/`;
    return path;
  };

  const ensureContainer = async (containerUrl) => {
    try {
      await createContainerAt(containerUrl, { fetch: session.fetch });
    } catch (err) {
      if (err?.statusCode !== 409) {
        throw err;
      }
    }
  };

  const ensureUploadContainer = async (path) => {
    const { podRoot: root } = await writableCatalogContext(session);
    if (!root) throw new Error("Missing pod root.");
    const normalized = normalizeUploadPath(path);
    const uploads = `${root}${normalized.replace(/^\//, "")}`;
    const segments = normalized.split("/").filter(Boolean);
    let current = root;
    for (const segment of segments) {
      current = `${current}${segment}/`;
      await ensureContainer(current);
    }
    return uploads;
  };

  const uploadFile = async (file, pathOverride, mediaType, uploaded, restricted = false) => {
    if (!file) return "";
    const uploads = await ensureUploadContainer(pathOverride);
    if (restricted) await assertRestrictedUploadFolder(session, uploads);
    return uploadNewFile(session.fetch, uploads, file, mediaType, uploaded);
  };

  const handleDatasetFileSelect = (event) => {
    const files = Array.from(event?.target?.files || []);
    setDatasetUpload({ files, urls: [], error: "" });
    setSelectedDatasetUrls([]);
  };

  const handleModelFileSelect = (event) => {
    const file = event?.target?.files?.[0];
    setModelUpload({ file: file || null, url: "", error: "" });
    if (!file) return;
    if (!isTtlResource(file.name)) {
      setModelUpload({ file: null, url: "", error: "Only TTL files are allowed." });
      return;
    }
    setNewDataset(prev => ({
      ...prev,
      access_url_semantic_model: ""
    }));
  };

  const handleDatasetDrop = (event) => {
    event.preventDefault();
    const files = Array.from(event.dataTransfer?.files || []);
    if (files.length === 0) return;
    handleDatasetFileSelect({ target: { files } });
  };

  const handleModelDrop = (event) => {
    event.preventDefault();
    const file = event.dataTransfer?.files?.[0];
    if (!file) return;
    if (!isTtlResource(file.name)) {
      setModelUpload({ file: null, url: "", error: "Only TTL files are allowed." });
      return;
    }
    handleModelFileSelect({ target: { files: [file] } });
  };

  const handleSave = async () => {
    const uploaded = [];
    try {
      const pendingDataset = validate(newDataset, {
        hasSource: sources.length > 0,
        sourceUrls: datasetSource === "upload" ? [] : sources,
        mediaTypes,
        modelUrl: modelSource === "upload" ? "" : newDataset.access_url_semantic_model?.trim(),
        hasModel: Boolean(modelSource === "upload" ? modelUpload.file : newDataset.access_url_semantic_model?.trim()),
      });
      if (!pendingDataset) return;
      const issues = metadataIssues(newDataset.metadataSelection || metadataSelection({}), [], true);
      if (issues.length) { alert((language === 'de' ? 'Bitte Kategorien prüfen: ' : 'Please check categories: ') + issues.map(issue => metadataLabel(issue.field.label, language)).join(', ')); return; }
      if (datasetSource === "external") pendingDataset.is_public = true;
      setLoading(true);

      if (isAutomaticSeries && datasetSource !== "upload") {
        const parents = new Set(sources.map(url => new URL("./", url).href));
        if (parents.size !== 1) throw new Error("A series must describe files from one Solid container. Add unrelated files separately.");
        await validateSeriesContainer(session, [...parents][0], sources);
        for (const resourceUrl of sources) {
          const existing = findExistingDatasetForResource(resourceUrl);
          if (existing?.datasetUrl) await validateSeriesMembers(session, [existing.datasetUrl]);
        }
      }

      const uploadsModel = showSemanticModel && modelSource === "upload" && modelUpload.file &&
        !pendingDataset.access_url_semantic_model?.trim();
      if (isAutomaticSeries || pendingDataset.is_public) {
        const { podRoot } = await writableCatalogContext(session);
        const changes = [];
        if (pendingDataset.is_public && uploadsModel) changes.push(`${modelUpload.file.name} · ${t("New file")} → ${t("Public")}`);
        for (const source of sources) {
          if (isAutomaticSeries && findExistingDatasetForResource(source)?.datasetUrl) continue;
          const before = datasetSource === "upload" ? "New file" : await currentDataVisibility(session, source, podRoot);
          if (before === "External") continue;
          const after = pendingDataset.is_public ? "Public" : "Restricted";
          if (isAutomaticSeries || before !== after) changes.push(`${source.name || source} · ${t(before)} → ${t(after)}`);
        }
        if (changes.length && !window.confirm([t("Confirm file permissions"), ...changes].join("\n"))) return;
      }

      const datasetResourceUrls = [];
      for (const media of mediaTypes) {
        const url = datasetSource === "upload"
          ? await uploadFile(media.source, datasetUploadPath, media.value.trim(), uploaded, !pendingDataset.is_public)
          : media.source;
        datasetResourceUrls.push(url);
      }
      if (datasetSource === "upload") {
        setDatasetUpload(prev => ({ ...prev, urls: datasetResourceUrls, error: "" }));
      }

      let semanticModelUrl = pendingDataset.access_url_semantic_model?.trim();
      let uploadedModelUrl = "";
      if (uploadsModel) {
        const url = await uploadFile(modelUpload.file, modelUploadPath, undefined, uploaded);
        semanticModelUrl = url;
        uploadedModelUrl = url;
        setModelUpload(prev => ({ ...prev, url, error: "" }));
        setNewDataset(prev => ({
          ...prev,
          access_url_semantic_model: url
        }));
      }

      const context = await writableCatalogContext(session);
      await ensureCatalogStructure(session, {
        ...context,
        title: solidUserName ? `${solidUserName}'s Catalog` : undefined,
      });

      if (isAutomaticSeries) {
        const memberDatasetUrls = [];
        for (const [index, resourceUrl] of datasetResourceUrls.entries()) {
          const existingDataset = findExistingDatasetForResource(resourceUrl);
          if (existingDataset?.datasetUrl) {
            memberDatasetUrls.push(existingDataset.datasetUrl);
            continue;
          }

          const created = await createDataset(session, {
            ...pendingDataset,
            ...context,
            title: getDatasetTitleFromUrl(resourceUrl).trim() || pendingDataset.title,
            access_url_dataset: resourceUrl,
            access_url_semantic_model: semanticModelUrl,
            file_format: mediaTypes[index].value.trim(),
            distribution_access_type: "download",
            is_public: datasetSource === "external" ? true : pendingDataset.is_public,
            webid: webId,
          });
          memberDatasetUrls.push(created.datasetUrl);
        }

        await createDatasetSeries(session, {
          title: pendingDataset.title,
          description: pendingDataset.description,
          theme: pendingDataset.theme,
          ...(pendingDataset.themeTags ? {themeTags: pendingDataset.themeTags} : {}),
          metadataSelection: pendingDataset.metadataSelection,
          issued: pendingDataset.issued,
          publisher: pendingDataset.publisher,
          contact_point: pendingDataset.contact_point,
          webid: webId,
          container_url: new URL("./", datasetResourceUrls[0]).href,
          seriesMembers: uniqueUrls(memberDatasetUrls),
        });
      } else {
        const resourceUrl = datasetResourceUrls[0];
        await createDataset(session, {
          ...pendingDataset,
          ...context,
          access_url_dataset: resourceUrl,
          access_url_semantic_model: semanticModelUrl,
          file_format: mediaTypes[0].value.trim(),
          webid: webId,
        });
      }

      const modelShared = !pendingDataset.is_public ||
        await shareUploadedModel(ensurePublicReadOnlyResourceAccess, session, uploadedModelUrl, context.podRoot);
      await fetchDatasets();
      onClose();
      if (!modelShared) alert(unsharedModelMessage(t, uploadedModelUrl));
    } catch (err) {
      console.error("Error saving dataset/series:", err);
      alert(publicationError(err, uploaded));
    } finally {
      setLoading(false);
    }
  };

  const renderSourceToggle = (value, onChange) => (
    <div className="source-toggle">
      <button
        type="button"
        className={`toggle-btn ${value === "upload" ? "active" : ""}`}
        onClick={() => onChange("upload")}
      >
        Upload file
      </button>
      <button
        type="button"
        className={`toggle-btn ${value === "pod" ? "active" : ""}`}
        onClick={() => onChange("pod")}
      >
        Select from pod
      </button>
      <button
        type="button"
        className={`toggle-btn ${value === "external" ? "active" : ""}`}
        onClick={() => onChange("external")}
      >
        External link
      </button>
    </div>
  );

  const handleRemoveDatasetUploadFile = (indexToRemove) => {
    const nextFiles = datasetUploadFiles.filter((_, index) => index !== indexToRemove);
    setDatasetUpload({ files: nextFiles, urls: [], error: "" });
  };

  const handleExternalDatasetLinkChange = (indexToUpdate, value) => {
    const nextLinks = externalDatasetLinks.map((link, index) =>
      index === indexToUpdate ? value : link
    );
    setExternalDatasetLinks(nextLinks);
  };

  const handleAddExternalDatasetLink = () => {
    setExternalDatasetLinks(prev => [...prev, ""]);
  };

  const handleRemoveExternalDatasetLink = (indexToRemove) => {
    const nextLinks = externalDatasetLinks.filter((_, index) => index !== indexToRemove);
    const safeLinks = nextLinks.length > 0 ? nextLinks : [""];
    setExternalDatasetLinks(safeLinks);
  };

  const renderUploadBox = ({ label, accept, onFileChange, onDrop, state, inputId, hint, multiple = false, onRemoveFile }) => {
    const selectedFiles = state.files || (state.file ? [state.file] : []);
    const uploadedUrls = state.urls || (state.url ? [state.url] : []);

    return (
      <div className="upload-box">
        <div
          className="upload-drop"
          onDragOver={(e) => e.preventDefault()}
          onDrop={onDrop}
        >
          <div className="upload-icon">
            <i className="fa-solid fa-cloud-arrow-up"></i>
          </div>
          <div className="upload-text">
            <strong>Drag & drop</strong> your file{multiple ? "s" : ""} here
          </div>
          <div className="upload-subtext">or</div>
          <label htmlFor={inputId} className="upload-button">
            Browse files
          </label>
          <input
            id={inputId}
            type="file"
            aria-required="true"
            accept={accept}
            multiple={multiple}
            onChange={onFileChange}
            className="upload-input"
          />
        </div>
        {selectedFiles.length > 0 && (
          <div className="upload-selected-files">
            <span>{selectedFiles.length} file{selectedFiles.length === 1 ? "" : "s"} selected</span>
            {selectedFiles.map((file, index) => (
              <div key={`${file.name}-${file.size}-${file.lastModified}-${index}`} className="upload-selected-file">
                <div>
                  <strong translate="no">{file.name}</strong>
                  <small>{Math.ceil((file.size || 0) / 1024)} KB</small>
                </div>
                {onRemoveFile && (
                  <button type="button" onClick={() => onRemoveFile(index)} aria-label={`Remove ${file.name}`} title="Remove">
                    <i className="fa-solid fa-xmark"></i>
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
        {hint && <div className="upload-hint">{hint}</div>}
        {uploadedUrls.length > 0 && (
          <div className="upload-hint success">Uploaded {uploadedUrls.length} file{uploadedUrls.length === 1 ? "" : "s"}.</div>
        )}
        {state.error && <div className="upload-hint error">{state.error}</div>}
      </div>
    );
  };

  const renderExternalUrlInput = ({ label, name, value, placeholder, hint }) => (
    <div className="mb-3">
      <label className="font-weight-bold mb-2">{label}</label>
      <input
        className="form-control"
        type="url"
        required
        aria-label={t(label)}
        name={name}
        value={value}
        onChange={handleInputChange}
        placeholder={placeholder}
      />
      {hint && <div className="upload-hint">{hint}</div>}
    </div>
  );

  const renderExternalDatasetLinks = () => (
    <div className="external-link-list">
      <div className="external-link-list-header">
        <label>Direct dataset download URL</label>
      </div>
      {externalDatasetLinks.map((link, index) => (
        <div className="external-link-row" key={`external-link-${index}`}>
          <input
            className="form-control"
            type="url"
            aria-label={t("Direct dataset download URL") + " " + (index + 1)}
            aria-required={externalDatasetLinks.length === 1}
            value={link}
            onChange={(event) => handleExternalDatasetLinkChange(index, event.target.value)}
            placeholder="https://..."
          />
          <button
            type="button"
            className="external-link-remove"
            onClick={() => handleRemoveExternalDatasetLink(index)}
            disabled={externalDatasetLinks.length === 1 && !link.trim()}
            aria-label="Remove external link"
            title="Remove"
          >
            <i className="fa-solid fa-xmark"></i>
          </button>
        </div>
      ))}
      <button type="button" className="external-link-add" onClick={handleAddExternalDatasetLink}>
        <i className="fa-solid fa-plus"></i>
        Add External Link
      </button>
    </div>
  );

  return (
    <CatalogModal className="catalog-form-dialog" label={t("Add Dataset")} onClose={onClose}>
    <div className="dataset-add-modal catalog-form-content">
      <div className="modal-dialog modal-xl" role="document">
        <div className="modal-content">
          <div className="modal-header">
            <h5 className="modal-title">
              <i className="fa-solid fa-plus mr-2"></i> Add Dataset
            </h5>
            <button type="button" className="close" onClick={onClose} aria-label="Close">
              <span>&times;</span>
            </button>
          </div>

          <div className="modal-body" {...bodyProps}>
            <div className="pod-info-card mb-4">
              <div className="pod-info-left">
                {solidUserPhoto ? (
                  <img src={solidUserPhoto} alt="Pod owner" className="pod-avatar" />
                ) : (
                  <div className="pod-avatar pod-avatar--placeholder">
                    <i className="fa-solid fa-user"></i>
                  </div>
                )}
                <div>
                  <div className="pod-name">{solidUserName || "Solid Pod User"}</div>
                  <div className="pod-meta">{newDataset.contact_point || "No email provided"}</div>
                  <div className="pod-meta pod-webid">
                    <i className="fa-solid fa-link"></i>
                    <span>{webId || "No WebID"}</span>
                  </div>
                </div>
              </div>
            </div>

            <RequiredHint/>
            <CatalogMetadataFields value={newDataset.metadataSelection} disabled={loading} onChange={metadataSelection => setNewDataset(previous => ({...previous, metadataSelection}))}/>
            <div className="form-section mb-4">
              <h6 className="section-title">{isAutomaticSeries ? "Dataset Series" : "General Information"}</h6>
              <DatasetFields value={newDataset} setValue={setNewDataset} series={isAutomaticSeries}
                existingDatasets={existingDatasets} themeTagsRef={themeTagsRef} disabled={loading}
                showAccess={!requiresPublicAccess}/>
            </div>

            <div className="form-section">
              <RequiredHeading name="source" label="Data source"/>
              {renderSourceToggle(datasetSource, handleDatasetSourceChange)}
              {datasetSource === "upload" && (
                <PodContainerPicker
                  onSelectPath={(path) => setDatasetUploadPath(normalizeUploadPath(path, "/"))}
                  webId={webId}
                />
              )}
              {datasetSource === "upload" ? (
                renderUploadBox({
                  label: "Upload dataset files",
                  onFileChange: handleDatasetFileSelect,
                  onDrop: handleDatasetDrop,
                  state: datasetUpload,
                  inputId: "dataset-upload-input",
                  multiple: true,
                  onRemoveFile: handleRemoveDatasetUploadFile,
                })
              ) : datasetSource === "pod" ? (
                <PodResourcePicker
                  multiple
                  resourceType="dataset"
                  initialFolder={demo?.dataFolder}
                  selectedUrls={selectedDatasetUrls}
                  webId={webId}
                  onSelect={fileUrls => setSelectedDatasetUrls(uniqueUrls(fileUrls))}
                />
              ) : (
                renderExternalDatasetLinks()
              )}
              <MediaTypeFields mediaTypes={mediaTypes} disabled={loading}/>
            </div>

            <div className="form-section">
              <div className="section-header">
                <div>
                  <RequiredHeading name="model" label="Semantic model or schema"/>
                </div>
                <div className="d-flex gap-2 semantic-model-actions">
                  <a
                    href="http://plasma.uni-wuppertal.de/modelings"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="btn btn-outline-primary btn-sm"
                  >
                    <i className="fa-solid fa-plus mr-1"></i> Create Semantic Model
                  </a>
                </div>
              </div>
              {showSemanticModel && (
                <>
                  {renderSourceToggle(modelSource, handleModelSourceChange)}
                  {modelSource === "upload" && (
                    <PodContainerPicker
                      onSelectPath={(path) => setModelUploadPath(normalizeUploadPath(path, "/"))}
                      webId={webId}
                    />
                  )}
                  {modelSource === "upload" ? (
                    renderUploadBox({
                      label: "Upload semantic model",
                      accept: ".ttl",
                      onFileChange: handleModelFileSelect,
                      onDrop: handleModelDrop,
                      state: modelUpload,
                      hint: "Allowed: TTL",
                      inputId: "model-upload-input",
                    })
                  ) : modelSource === "pod" ? (
                    <PodResourcePicker
                      label="Select Semantic Model"
                      resourceType="semanticModel"
                      initialFolder={demo?.modelFolder}
                      selectedUrl={newDataset.access_url_semantic_model}
                      webId={webId}
                      onSelect={(fileUrl) =>
                        setNewDataset(prev => ({
                          ...prev,
                          access_url_semantic_model: fileUrl,
                        }))
                      }
                    />
                  ) : (
                    renderExternalUrlInput({
                      label: "Public model or schema IRI",
                      name: "access_url_semantic_model",
                      value: newDataset.access_url_semantic_model,
                      placeholder: "https://example.org/model.ttl",
                    })
                  )}
                </>
              )}
            </div>
          </div>

          <div className="modal-footer">
            {feedback}
            <button
              className="btn btn-success"
              onClick={handleSave}
              disabled={loading}
            >
              {loading ? (
                <i className="fa-solid fa-spinner fa-spin mr-2"></i>
              ) : (
                <i className="fa-solid fa-floppy-disk mr-2"></i>
              )}
              {loading ? "Saving..." : isAutomaticSeries ? "Save Series" : "Save Dataset"}
            </button>
          </div>
        </div>
      </div>
    </div>
    </CatalogModal>
  );
};

export default DatasetAddModal;
