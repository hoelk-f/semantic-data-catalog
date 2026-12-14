import React, { useState } from 'react';
import { deleteDatasetEntry, deleteSeriesEntry } from "../solidCatalog";
import { session } from "../solidSession";

const DatasetDeleteModal = ({ onClose, onDeleted, dataset, fetchDatasets }) => {
  const [errorMessage, setErrorMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const handleDelete = async () => {
    if (busy) return;
    setBusy(true);
    setErrorMessage("");
    try {
      if (!dataset) return;
      if (dataset.datasetType === "series") {
        await deleteSeriesEntry(session, dataset.datasetUrl, dataset.identifier);
      } else {
        await deleteDatasetEntry(session, dataset.datasetUrl, dataset.identifier);
      }
      await fetchDatasets();
      if (onDeleted) {
        onDeleted();
      } else {
        onClose();
      }
    } catch (error) {
      setErrorMessage(error.message || "Deletion failed. Please try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal fade show modal-show dataset-add-modal dataset-delete-modal" tabIndex="-1" role="dialog">
      <div className="modal-dialog modal-xl" role="document">
        <div className="modal-content">
          <div className="modal-header">
            <h5 className="modal-title">
              <i className="fa-solid fa-trash mr-2"></i> Delete {dataset?.datasetType === "series" ? "Series" : "Dataset"}
            </h5>
            <button type="button" className="close" onClick={onClose} aria-label="Close">
              <span aria-hidden="true">&times;</span>
            </button>
          </div>

          <div className="modal-body text-center dataset-delete-modal-body">
            <i className="fa-solid fa-triangle-exclamation text-danger dataset-delete-modal-icon"></i>
            {errorMessage && <p role="alert" className="text-danger">{errorMessage}</p>}
            <p className="lead dataset-delete-modal-message">
              Are you sure you want to delete this {dataset?.datasetType === "series" ? "series" : "dataset"}?
            </p>
          </div>

          <div className="modal-footer justify-content-end">
            <button type="button" className="btn btn-danger" disabled={busy} onClick={handleDelete}>Delete</button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default DatasetDeleteModal;
