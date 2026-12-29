import { uploadNewFile, publicationError, isFieldModelUrl, shareUploadedModel, unsharedModelMessage } from "../datasetPublication";
import React, { useState, useEffect } from 'react';
import { session } from "../solidSession";
import CatalogModal from "./CatalogModal";
import {DatasetFields, MediaTypeFields, RequiredHeading, useDatasetForm, useMediaTypes} from "./DatasetFormFields";
import {RequiredHint} from "./RequiredField";
import {CatalogMetadataFields} from "./CatalogMetadata";
import {metadataIssues, metadataLabel, metadataSelection, allDatasetThemes} from "../catalogMetadata";
import { useI18n } from "../i18n";
import DatasetModelLink from "./DatasetModelLink";
import { additionalDatasetModels } from "../modelReference";
import { assertRestrictedUploadFolder, ensurePublicReadOnlyResourceAccess, writableCatalogContext, loadAggregatedDatasets, updateDataset, updateDatasetSeries } from "../solidCatalog";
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

const DatasetEditModal = ({ dataset, onClose, fetchDatasets }) => {
  const { t, language } = useI18n();
  const {themeTagsRef, validate, bodyProps, feedback} = useDatasetForm();
  // Shared Solid session instance

  const [editedDataset, setEditedDataset] = useState(null);
  const [webId, setWebId] = useState('');
  const [loading, setLoading] = useState(false);
  const [datasetSource, setDatasetSource] = useState("pod");
  const [modelSource, setModelSource] = useState("pod");
  const [datasetUpload, setDatasetUpload] = useState({ file: null, url: "", error: "" });
  const [modelUpload, setModelUpload] = useState({ file: null, url: "", error: "" });
  const [datasetUploadPath, setDatasetUploadPath] = useState("/");
  const [modelUploadPath, setModelUploadPath] = useState("/");
  const [solidUserName, setSolidUserName] = useState('');
  const [solidUserPhoto, setSolidUserPhoto] = useState('');
  const showSemanticModel = true;
  const [existingDatasets, setExistingDatasets] = useState([]);
  const [seriesMembers, setSeriesMembers] = useState([]);
  const [seriesData, setSeriesData] = useState({
    title: "",
    description: "",
    theme: "",
    issued: "",
    publisher: "",
    contact_point: "",
  });
  const requiresPublicAccess = datasetSource === "external";

  const isSeries = dataset?.datasetType === "series";
  const source = datasetSource === "upload" ? datasetUpload.file : editedDataset?.access_url_dataset?.trim();
  const mediaTypes = useMediaTypes(!isSeries && source ? [source] : [], {dataset});

  useEffect(() => {
    if (!requiresPublicAccess || !editedDataset || editedDataset.is_public) return;
    setEditedDataset(prev => ({ ...prev, is_public: true }));
  }, [requiresPublicAccess, editedDataset]);

  useEffect(() => {
    if (!dataset) return;

    const podRoot = session.info.webId
      ? (() => {
          const base = session.info.webId.split("/profile/")[0];
          return base.endsWith("/") ? base : `${base}/`;
        })()
      : "";

    const fieldModel = dataset.datasetSemanticModels?.find(url => isFieldModelUrl(url, dataset.datasetUrl));
    setEditedDataset({
      ...dataset,
      fieldModelUrl: fieldModel || "",
      replacesFieldModelUrl: fieldModel,
      publisher: dataset.publisher || dataset.publisher_url || undefined,
      issued: dataset.issued?.split('T')[0] || '',
      modified: dataset.modified?.split('T')[0] || '',
      distribution_access_type: dataset.distribution_access_type || "download",
    });
    setDatasetSource(
      (dataset.distribution_access_type || "download") === "access" ? "external" : "pod"
    );
    setModelSource(
      dataset.access_url_semantic_model &&
        (!podRoot || !dataset.access_url_semantic_model.startsWith(podRoot))
        ? "external"
        : "pod"
    );

    if (dataset.datasetType === "series") {
      setSeriesData({
        title: dataset.title || "",
        description: dataset.description || "",
        theme: dataset.theme || "",
        issued: dataset.issued?.split('T')[0] || '',
        publisher: dataset.publisher || dataset.publisher_url || undefined,
        publisher_url: dataset.publisher_url,
        themes: dataset.themes,
        contact_point: dataset.contact_point || "",
      });
      setSeriesMembers(
        (dataset.seriesMembers || []).filter(Boolean).map((url) => ({
          kind: "existing",
          datasetUrl: url,
          label: url,
        }))
      );
    } else {
      setSeriesMembers([]);
    }
  }, [dataset]);

  useEffect(() => {
    const loadProfileAndFiles = async () => {
      if (!session.info.isLoggedIn || !session.info.webId) return;

      try {
        const profileDataset = await getSolidDataset(session.info.webId, { fetch: session.fetch });
        const profile = getThing(profileDataset, session.info.webId);
        const name = getStringNoLocale(profile, FOAF.name)?.trim() || getStringNoLocale(profile, VCARD.fn)?.trim() || "";
        const emailNode = getUrlAll(profile, VCARD.hasEmail)[0];
        let email = '';
        if (emailNode) {
          const emailThing = getThing(profileDataset, emailNode);
          email = getUrl(emailThing, VCARD.value)?.replace('mailto:', '') || '';
        }

        setSolidUserName(name);
        setWebId(session.info.webId);
        setEditedDataset(prev => ({
          ...prev,
          publisher: prev.publisher ?? name,
          contact_point: prev.contact_point || email,
          webid: session.info.webId
        }));
        setSeriesData(prev => ({
          ...prev,
          publisher: prev.publisher ?? name,
          contact_point: prev.contact_point || email,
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
      } catch (err) {
        console.error("Failed to load pod data", err);
      }
    };

    loadProfileAndFiles();
  }, [session]);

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
    const file = event?.target?.files?.[0];
    setDatasetUpload({ file: file || null, url: "", error: "" });
  };

  const handleModelFileSelect = (event) => {
    const file = event?.target?.files?.[0];
    setModelUpload({ file: file || null, url: "", error: "" });
    if (!file) return;
    if (!isTtlResource(file.name)) {
      setModelUpload({ file: null, url: "", error: "Only TTL files are allowed." });
      return;
    }
  };

  const handleDatasetDrop = (event) => {
    event.preventDefault();
    const file = event.dataTransfer?.files?.[0];
    if (!file) return;
    handleDatasetFileSelect({ target: { files: [file] } });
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

  const handleInputChange = ({target: {name, value}}) => {
    setEditedDataset(prev => ({ ...prev, [name]: value }));
  };

  const handleDatasetSourceChange = (next) => {
    setDatasetSource(next);
    if (next !== "upload") {
      setDatasetUpload({ file: null, url: "", error: "" });
    }
    setEditedDataset(prev => ({
      ...prev,
      access_url_dataset: "",
      distribution_access_type: "download",
      is_public: next === "external",
    }));
  };

  const handleModelSourceChange = (next) => {
    setModelSource(next);
    if (next !== "upload") {
      setModelUpload({ file: null, url: "", error: "" });
    }
    setEditedDataset(prev => ({
      ...prev,
      access_url_semantic_model: "",
    }));
  };

  const handleSave = async () => {
    const uploaded = [];
    let unsharedModel = "";
    try {
      const data = isSeries ? seriesData : editedDataset;
      const pending = validate(data, isSeries ? {
        hasMembers: seriesMembers.some(member => member.kind === "existing" && member.datasetUrl),
      } : {
        sourceUrls: datasetSource === "upload" ? [] : [data.access_url_dataset?.trim()],
        modelUrl: modelSource === "upload" ? "" : data.access_url_semantic_model?.trim(),
        hasSource: Boolean(source),
        mediaTypes,
        hasModel: Boolean(modelSource === "upload" ? modelUpload.file : data.access_url_semantic_model?.trim()),
      });
      if (!pending) return;
      const selection = data.metadataSelection || metadataSelection(dataset);
      const issues = metadataIssues(selection, allDatasetThemes(dataset), false);
      if (issues.length) { alert((language === 'de' ? 'Bitte Kategorien prüfen: ' : 'Please check categories: ') + issues.map(issue => metadataLabel(issue.field.label, language)).join(', ')); return; }
      setLoading(true);
      if (isSeries) {
        const memberUrls = seriesMembers
          .filter((member) => member.kind === "existing" && member.datasetUrl)
          .map((member) => member.datasetUrl);
        await updateDatasetSeries(session, {
          ...pending,
          container_url: dataset.access_url_dataset,
          identifier: dataset.identifier,
          datasetUrl: dataset.datasetUrl,
          seriesUrl: dataset.datasetUrl,
          seriesMembers: Array.from(new Set(memberUrls)),
          webid: webId,
        });
      } else {
        if (datasetSource === "external") pending.is_public = true;
        pending.file_format = mediaTypes[0].value.trim();
        pending.access_url_dataset = pending.access_url_dataset?.trim();
        pending.access_url_semantic_model = pending.access_url_semantic_model?.trim();
        if (datasetSource === "upload" && datasetUpload.file) {
          const url = await uploadFile(datasetUpload.file, datasetUploadPath, pending.file_format, uploaded, !pending.is_public);
          pending.access_url_dataset = url;
          setDatasetUpload(prev => ({ ...prev, url, error: "" }));
          setEditedDataset(prev => ({
            ...prev,
            access_url_dataset: url,
          }));
        }
        let uploadedModelUrl = "";
        if (showSemanticModel && modelSource === "upload" && modelUpload.file) {
          const url = await uploadFile(modelUpload.file, modelUploadPath, undefined, uploaded);
          pending.access_url_semantic_model = url;
          uploadedModelUrl = url;
          setModelUpload(prev => ({ ...prev, url, error: "" }));
          setEditedDataset(prev => ({
            ...prev,
            access_url_semantic_model: url
          }));
        }
        await updateDataset(session, { ...pending, distribution_access_type: "download" });
        if (pending.is_public && uploadedModelUrl) {
          const { podRoot } = await writableCatalogContext(session);
          if (!await shareUploadedModel(ensurePublicReadOnlyResourceAccess, session, uploadedModelUrl, podRoot)) {
            unsharedModel = uploadedModelUrl;
          }
        }
      }
      await fetchDatasets();
      onClose();
      if (unsharedModel) alert(unsharedModelMessage(t, unsharedModel));
    } catch (err) {
      console.error("Error updating dataset:", err);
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

  const renderUploadBox = ({ label, accept, onFileChange, onDrop, state, inputId, hint }) => (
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
          <strong>Drag & drop</strong> your file here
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
          onChange={onFileChange}
          className="upload-input"
        />
      </div>
      {state.file && (
        <div className="upload-selected-files">
          <span>1 file selected</span>
          <div className="upload-selected-file">
            <div>
              <strong translate="no">{state.file.name}</strong>
              <small>{Math.ceil((state.file.size || 0) / 1024)} KB</small>
            </div>
          </div>
        </div>
      )}
      {hint && <div className="upload-hint">{hint}</div>}
      {state.url && (
        <div className="upload-hint success">Uploaded to {state.url}</div>
      )}
      {state.error && <div className="upload-hint error">{state.error}</div>}
    </div>
  );

  const renderExternalUrlInput = ({ label, name, value, placeholder, hint }) => (
    <div className="mb-3">
      <label className="font-weight-bold mb-2">{label}</label>
      <input
        className="form-control"
        type="url"
        required
        aria-label={t(label)}
        name={name}
        value={value || ""}
        onChange={handleInputChange}
        placeholder={placeholder}
      />
      {hint && <div className="upload-hint">{hint}</div>}
    </div>
  );

  if (!editedDataset) return null;
  const resolveMemberLabel = (member) => {
    if (!member) return "Dataset";
    const match = existingDatasets.find((item) => item.datasetUrl === member.datasetUrl);
    const resolved = match?.title || match?.identifier || member.datasetUrl || "Dataset";
    if (!member.label) return resolved;
    if (member.label === member.datasetUrl) return resolved;
    return member.label;
  };

  return (
    <CatalogModal className="catalog-form-dialog" label={t(isSeries ? "Edit Dataset Series" : "Edit Dataset")} onClose={onClose}>
    <div className="dataset-add-modal catalog-form-content">
      <div className="modal-dialog modal-xl">
        <div className="modal-content">
          <div className="modal-header">
            <h5 className="modal-title">
              <i className="fa-solid fa-pen-to-square mr-2"></i> {isSeries ? "Edit Dataset Series" : "Edit Dataset"}
            </h5>
            <button type="button" className="close" onClick={onClose} aria-label="Close"><span>&times;</span></button>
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
                  <div className="pod-meta">{editedDataset.contact_point || "No email provided"}</div>
                  <div className="pod-meta pod-webid">
                    <i className="fa-solid fa-link"></i>
                    <span>{webId || "No WebID"}</span>
                  </div>
                </div>
              </div>
            </div>

            <RequiredHint/>
            <CatalogMetadataFields dataset={dataset} value={(isSeries ? seriesData : editedDataset)?.metadataSelection} disabled={loading} onChange={metadataSelection => (isSeries ? setSeriesData : setEditedDataset)(previous => ({...previous, metadataSelection}))}/>
            {!isSeries && (
              <>
                <div className="form-section mb-4">
                  <h6 className="section-title">General Information</h6>
                  <DatasetFields value={editedDataset} setValue={setEditedDataset} series={false}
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
                      label: "Upload dataset file",
                      onFileChange: handleDatasetFileSelect,
                      onDrop: handleDatasetDrop,
                      state: datasetUpload,
                      inputId: "edit-dataset-upload-input",
                    })
                  ) : datasetSource === "pod" ? (
                    <PodResourcePicker
                      label="Select Dataset File"
                      resourceType="dataset"
                      selectedUrl={editedDataset.access_url_dataset}
                      webId={webId}
                      onSelect={(fileUrl) =>
                        setEditedDataset(prev => ({
                          ...prev,
                          access_url_dataset: fileUrl,
                        }))
                      }
                    />
                  ) : (
                    renderExternalUrlInput({
                      label: "Direct dataset download URL",
                      name: "access_url_dataset",
                      value: editedDataset.access_url_dataset,
                      placeholder: "https://...",
                    })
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
                  {additionalDatasetModels(dataset).map(url => (
                    <div className="mb-3 text-break" key={url}>
                      <div className="form-label">Dataset semantic model (read-only)</div>
                      <DatasetModelLink dataset={dataset} url={url}/>
                    </div>
                  ))}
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
                          inputId: "edit-model-upload-input",
                        })
                      ) : modelSource === "pod" ? (
                        <PodResourcePicker
                          label="Select Semantic Model"
                          resourceType="semanticModel"
                          selectedUrl={editedDataset.access_url_semantic_model}
                          webId={webId}
                          onSelect={(fileUrl) =>
                            setEditedDataset(prev => ({
                              ...prev,
                              access_url_semantic_model: fileUrl,
                            }))
                          }
                        />
                      ) : (
                        renderExternalUrlInput({
                          label: "Public model or schema IRI",
                          name: "access_url_semantic_model",
                          value: editedDataset.access_url_semantic_model,
                          placeholder: "https://example.org/model.ttl",
                        })
                      )}
                    </>
                  )}
                </div>
              </>
            )}

            {isSeries && (
              <div className="form-section mb-4">
                <div className="section-header">
                  <h6 className="section-title">Dataset Series</h6>
                </div>

                <DatasetFields value={seriesData} setValue={setSeriesData} series
                  existingDatasets={existingDatasets} themeTagsRef={themeTagsRef} disabled={loading}/>
                <div className="mb-3">
                  <RequiredHeading name="members" label="Series Members (Existing Datasets)"/>
                  <div className="d-flex flex-wrap gap-2">
                    {existingDatasets.map((item) => {
                      const selected = seriesMembers.some(
                        (member) => member.kind === "existing" && member.datasetUrl === item.datasetUrl
                      );
                      return (
                        <button
                          key={item.datasetUrl}
                          type="button"
                          className={`btn btn-sm ${selected ? "btn-primary" : "btn-outline-secondary"}`}
                          onClick={() => {
                            if (selected) {
                              setSeriesMembers((prev) =>
                                prev.filter(
                                  (member) =>
                                    !(
                                      member.kind === "existing" &&
                                      member.datasetUrl === item.datasetUrl
                                    )
                                )
                              );
                            } else {
                              setSeriesMembers((prev) => [
                                ...prev,
                                {
                                  kind: "existing",
                                  datasetUrl: item.datasetUrl,
                                  label: item.title || item.identifier || item.datasetUrl,
                                },
                              ]);
                            }
                          }}
                        >
                          <i className="fa-solid fa-database mr-2"></i>
                          {item.title || item.identifier || "Dataset"}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {seriesMembers.length > 0 && (
                  <div className="mb-3">
                    <label className="form-label-compact">Current Members</label>
                    <div className="d-flex flex-wrap gap-2">
                      {seriesMembers.map((member, idx) => (
                        <span key={`${member.kind}-${idx}`} className="badge badge-light border">
                          {resolveMemberLabel(member)}
                          <button
                            type="button"
                            className="btn btn-link btn-sm ml-2"
                            onClick={() =>
                              setSeriesMembers((prev) =>
                                prev.filter((_, index) => index !== idx)
                              )
                            }
                          >
                            x
                          </button>
                        </span>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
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
              {loading ? "Saving..." : "Save Changes"}
            </button>
          </div>
        </div>
      </div>
    </div>
    </CatalogModal>
  );
};

export default DatasetEditModal;
