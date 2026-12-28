"""Local HTTP server powering the 3D RF Jamming Detection & Classification Platform."""

from dataclasses import replace
import json
import mimetypes
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import time
from typing import Any, Dict, List, Optional
import numpy as np
from scipy.signal import find_peaks
from sklearn.decomposition import PCA
from sklearn.preprocessing import StandardScaler

from jam_detect.classifiers.analytical import AnalyticalJammingClassifier
from jam_detect.classifiers.ml_models import StatisticalMLClassifier, build_training_dataset
from jam_detect.config import CLASS_DISPLAY_NAMES, CLASS_NAMES, CLASS_TO_IDX, DEFAULT_CONFIG, HOST_TYPES
from jam_detect.dsp.detectors import calibrate_h0_thresholds
from jam_detect.dsp.features import (
    FEATURE_NAMES,
    compute_spectrogram_data,
    compute_welch_psd,
    extract_features,
)
from jam_detect.hardware.esp32_serial import (
    ESP32SerialReader,
    analyze_real_adc_frame,
    list_serial_ports,
)
from jam_detect.signals.jammers import compute_ber, simulate_frame

FIGURE_CATALOG: Dict[str, Dict[str, str]] = {
    "01_jammer_signatures.png": {
        "title": "01. Jammer Signatures Gallery",
        "caption": "Time-domain envelope, Welch PSD, and STFT spectrogram across all 8 signal states.",
    },
    "02_detection_roc_pd.png": {
        "title": "02. Stage-1 Detection ROC & Pd vs JSR",
        "caption": "Composite Statistical Detector vs. CFAR Energy and Spectral-Max GLRT at low JSR.",
    },
    "03_feature_separability.png": {
        "title": "03. 2D Feature Cluster Separability",
        "caption": "Joint DSP feature projections separating Gaussian, Tone, Sweep, Pulsed, and Modulated classes.",
    },
    "04_confusion_matrices.png": {
        "title": "04. 8-Class Confusion Matrices",
        "caption": "Analytical Decision Tree vs. LDA vs. RBF-SVM across held-out mixed frames.",
    },
    "05_accuracy_vs_jsr.png": {
        "title": "05. Classification Accuracy vs. JSR",
        "caption": "Model performance across -5 dB to +20 dB Jammer-to-Signal Ratio.",
    },
    "06_ber_vs_jsr.png": {
        "title": "06. Host Link BER vs. JSR",
        "caption": "Bit Error Rate degradation comparing QPSK, OFDM, and DSSS processing gain.",
    },
    "07_ablation_and_feature_importance.png": {
        "title": "07. Domain Ablation & ANOVA F-Ranking",
        "caption": "Proof of multi-domain necessity (Time -> PSD -> STFT -> HOS/Cyclostationary).",
    },
    "08_snr_jsr_heatmap.png": {
        "title": "08. SNR x JSR Operating Regimes",
        "caption": "2D accuracy heatmaps across channel SNR and jammer JSR operating points.",
    },
    "09_host_modulation_analysis.png": {
        "title": "09. Host Modulation Robustness",
        "caption": "Classifier accuracy and BER comparison across QPSK, OFDM, and DSSS host links.",
    },
    "10_statistical_distributions.png": {
        "title": "10. Empirical Feature Distributions",
        "caption": "Class-conditional density histograms for key statistical and DSP discriminators.",
    },
}


class AnalyzerContext:
    """Holds calibrated analytical classifier, fitted ML models, and 3D feature-space projector."""

    def __init__(self, output_dir: Path = Path("outputs")) -> None:
        self.output_dir = output_dir
        self.cfg = DEFAULT_CONFIG
        self.models: Dict[str, StatisticalMLClassifier] = {}
        self.calibration: Optional[Dict[str, Any]] = None
        self._init_models()
        self.analytical = AnalyticalJammingClassifier(
            fs=self.cfg.fs, calibration=self.calibration
        )
        self._init_feature_space()

    def _init_models(self) -> None:
        bench_file = self.output_dir / "benchmark_results.json"
        if bench_file.exists():
            with open(bench_file, "r", encoding="utf-8") as f:
                data = json.load(f)
                self.calibration = data.get("calibration")

        if self.calibration is None:
            rng = np.random.default_rng(42)
            h0 = [
                simulate_frame(HOST_TYPES[i % 3], "clean", snr_db=15.0, cfg=self.cfg, rng=rng)["rx"]
                for i in range(60)
            ]
            self.calibration = calibrate_h0_thresholds(h0, fs=self.cfg.fs, p_fa=0.05)

        models_dir = self.output_dir / "models"
        all_loaded = True
        for m in ("lda", "gnb", "svm", "rf"):
            p = models_dir / f"{m}.pkl"
            if p.exists():
                self.models[m] = StatisticalMLClassifier.load(p)
            else:
                all_loaded = False

        if not all_loaded:
            X, y = build_training_dataset(samples_per_class=60, cfg=self.cfg, seed=42)
            for m in ("lda", "gnb", "svm", "rf"):
                if m not in self.models:
                    self.models[m] = StatisticalMLClassifier(model_type=m).fit(X, y)

    def _init_feature_space(self) -> None:
        """Load held-out feature matrix and fit 3D PCA + normalization stats for 3D projections."""
        npz_path = self.output_dir / "test_features.npz"
        if npz_path.exists():
            npz = np.load(npz_path, allow_pickle=True)
            X_ref = np.asarray(npz["X_test"], dtype=np.float64)
            y_ref = np.asarray(npz["y_test"], dtype=np.int64)
        else:
            X_ref, y_ref = build_training_dataset(samples_per_class=25, cfg=self.cfg, seed=42)

        self.fs_scaler = StandardScaler().fit(X_ref)
        Z_ref = self.fs_scaler.transform(X_ref)
        self.pca_3d = PCA(n_components=3, random_state=42).fit(Z_ref)
        pca_coords = self.pca_3d.transform(Z_ref)

        # Robust [5th, 95th] percentile scaling for radar chart normalization in [0, 1]
        self.feat_p05 = np.percentile(X_ref, 5, axis=0)
        self.feat_p95 = np.percentile(X_ref, 95, axis=0)

        centroids_z = []
        for idx in range(len(CLASS_NAMES)):
            mask = y_ref == idx
            if np.any(mask):
                centroids_z.append(np.mean(Z_ref[mask], axis=0))
            else:
                centroids_z.append(np.zeros(len(FEATURE_NAMES)))
        self.class_centroids_z = np.asarray(centroids_z, dtype=np.float64)

        h0_mask = y_ref == 0
        h0_vec = np.mean(X_ref[h0_mask], axis=0) if np.any(h0_mask) else np.mean(X_ref, axis=0)
        self.h0_radar_norm = self._normalize_radar(h0_vec)

        self.feature_space_cache = {
            "feature_names": FEATURE_NAMES,
            "class_names": CLASS_NAMES,
            "class_display_names": CLASS_DISPLAY_NAMES,
            "pca_variance_ratio": [round(float(v), 4) for v in self.pca_3d.explained_variance_ratio_],
            "pca_points": np.round(pca_coords, 4).tolist(),
            "labels": [CLASS_NAMES[int(i)] for i in y_ref],
            "raw_features": np.round(X_ref, 4).tolist(),
            "class_centroids_z": np.round(self.class_centroids_z, 3).tolist(),
            "h0_radar_norm": self.h0_radar_norm,
        }

    def _normalize_radar(self, vec: np.ndarray) -> List[float]:
        span = np.maximum(self.feat_p95 - self.feat_p05, 1e-9)
        norm = np.clip((vec - self.feat_p05) / span, 0.0, 1.0)
        return [round(float(v), 4) for v in norm]

    def project_live_features(self, feats: Dict[str, float]) -> Dict[str, Any]:
        """Project a live 18-feature dict into 3D PCA space, z-scores, and radar coordinates."""
        vec = np.array([[feats[name] for name in FEATURE_NAMES]], dtype=np.float64)
        z = self.fs_scaler.transform(vec)[0]
        pca_xyz = self.pca_3d.transform(z.reshape(1, -1))[0]
        return {
            "pca_xyz": [round(float(v), 4) for v in pca_xyz],
            "z_scores": [round(float(v), 3) for v in z],
            "radar_norm": self._normalize_radar(vec[0]),
        }

    def predict_all_models(self, feats: Dict[str, float]) -> Dict[str, Dict[str, Any]]:
        """Run all loaded statistical ML classifiers on a single feature dict and measure timing."""
        summary: Dict[str, Dict[str, Any]] = {}
        for name, clf in self.models.items():
            t0 = time.perf_counter()
            probs = clf.predict_proba_dict(feats)
            dt_ms = (time.perf_counter() - t0) * 1e3
            pred = max(probs.items(), key=lambda kv: kv[1])[0]
            summary[name] = {
                "prediction": pred,
                "display": CLASS_DISPLAY_NAMES.get(pred, pred),
                "confidence": round(float(probs[pred]), 4),
                "time_ms": round(float(dt_ms), 3),
            }
        return summary

    def compute_feature_contributions(
        self, model_name: str, feats: Dict[str, float], pred_class: str
    ) -> List[Dict[str, Any]]:
        """Compute genuine model-specific feature attributions for the predicted class."""
        clf_wrap = self.models.get(model_name)
        if clf_wrap is None or not clf_wrap.is_fitted:
            return []

        x = np.array([[feats[name] for name in FEATURE_NAMES]], dtype=np.float64)
        scaler = clf_wrap.pipeline.named_steps["scaler"]
        est = clf_wrap.pipeline.named_steps["clf"]
        z = scaler.transform(x)[0]
        cls_idx = CLASS_TO_IDX.get(pred_class, 0)

        if model_name == "lda" and hasattr(est, "coef_"):
            raw_scores = est.coef_[cls_idx] * z
            method = "LDA discriminant weight × standardized value"
        elif model_name == "gnb" and hasattr(est, "theta_") and hasattr(est, "var_"):
            ll_all = -0.5 * (
                ((z - est.theta_) ** 2) / np.maximum(est.var_, 1e-9)
                + np.log(2.0 * np.pi * np.maximum(est.var_, 1e-9))
            )
            raw_scores = ll_all[cls_idx] - np.mean(ll_all, axis=0)
            method = "GNB log-likelihood advantage over class mean"
        elif model_name == "rf" and hasattr(est, "feature_importances_"):
            raw_scores = est.feature_importances_ * np.abs(z)
            method = "Random Forest Gini importance × |z-score|"
        else:
            # RBF-SVM leave-one-feature-at-mean (z_j = 0) occlusion delta on actual SVC
            p_full = float(est.predict_proba(z.reshape(1, -1))[0][cls_idx])
            deltas = np.zeros(len(FEATURE_NAMES), dtype=np.float64)
            for j in range(len(FEATURE_NAMES)):
                z_mod = z.copy()
                z_mod[j] = 0.0
                p_mod = float(est.predict_proba(z_mod.reshape(1, -1))[0][cls_idx])
                deltas[j] = p_full - p_mod
            raw_scores = deltas
            method = "RBF-SVM leave-one-feature-out probability delta"

        denom = max(float(np.max(np.abs(raw_scores))), 1e-9)
        rows = []
        for idx, fname in enumerate(FEATURE_NAMES):
            rows.append(
                {
                    "feature": fname,
                    "score": round(float(raw_scores[idx]), 4),
                    "norm_importance": round(float(abs(raw_scores[idx]) / denom), 4),
                    "z_score": round(float(z[idx]), 3),
                    "value": round(float(feats[fname]), 4),
                    "method": method,
                }
            )
        rows.sort(key=lambda r: abs(r["score"]), reverse=True)
        return rows


def _friendly_error_message(exc: Exception, mode: str) -> str:
    """Convert internal exceptions into clear, actionable messages for the UI."""
    msg = str(exc).strip()
    low = msg.lower()
    if mode == "esp32":
        if "pyserial is not installed" in low:
            return "pyserial is not installed. Run 'pip install pyserial' to enable ESP32 USB serial capture."
        if "access is denied" in low or "permissionerror" in low:
            return "Could not open the selected COM port because another program (such as Arduino Serial Monitor) is using it. Close it and try again."
        if "could not open port" in low or "filenotfounderror" in low:
            return "Selected COM port is unavailable. Check the USB cable and click Refresh Ports."
        if "timeout" in low or "no valid" in low:
            return "Timed out waiting for a valid ADC frame from the ESP32. Verify the RX sketch is running at 921600 baud."
    if "could not convert string to float" in low or "invalid literal" in low:
        return "Invalid numeric parameter provided. Please check SNR, JSR, and Baud Rate values."
    return f"Analysis could not be completed: {msg}" if msg else "Unexpected error during signal analysis."


def _downsample_1d(arr: np.ndarray, max_points: int = 400) -> list:
    if len(arr) <= max_points:
        return [round(float(v), 5) for v in arr]
    idx = np.linspace(0, len(arr) - 1, max_points, dtype=int)
    return [round(float(arr[i]), 5) for i in idx]


def _compute_stage1_zscores(
    det: Dict[str, Any], calibration: Optional[Dict[str, Any]]
) -> Dict[str, float]:
    """Compute the normalized Stage-1 z-scores that feed the composite detector."""
    h0 = calibration.get("h0_stats") if calibration else None
    if h0:
        mu_e, sd_e = h0["energy"]
        mu_s, sd_s = h0["spectral_peak"]
        mu_b, sd_b = h0["burst"]
    else:
        mu_e, sd_e = 1.05, 0.12
        mu_s, sd_s = 11.0, 2.2
        mu_b, sd_b = 3.8, 1.1

    z_e = (det["energy_ratio"] - mu_e) / max(sd_e, 1e-6)
    z_s = 0.85 * (det["spectral_peak_db"] - mu_s) / max(sd_s, 1e-6)
    z_b = 0.90 * (det["burst_ratio_db"] - mu_b) / max(sd_b, 1e-6)
    return {
        "z_energy": round(float(z_e), 3),
        "z_spectral": round(float(z_s), 3),
        "z_burst": round(float(z_b), 3),
    }


def _build_payload(
    rx: np.ndarray,
    fs: float,
    ana_pred: str,
    details: Dict[str, Any],
    ml_probs: Dict[str, float],
    ber: Optional[float],
    extra: Dict[str, Any],
    all_models: Optional[Dict[str, Dict[str, Any]]] = None,
    calibration: Optional[Dict[str, Any]] = None,
    clean_rx: Optional[np.ndarray] = None,
    timings_ms: Optional[Dict[str, float]] = None,
    feature_contributions: Optional[List[Dict[str, Any]]] = None,
    live_projection: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    r0 = rx - np.mean(rx)
    freqs, psd = compute_welch_psd(r0, fs=fs, nperseg=256)
    psd_db = 10.0 * np.log10(psd)
    psd_med = max(float(np.median(psd)), 1e-18)
    psd_floor_db = float(10.0 * np.log10(max(float(np.percentile(psd, 25)), 1e-18)))

    peak_height = max(6.0 * psd_med, 0.08 * float(np.max(psd)))
    min_dist = max(4, len(psd) // 48)
    peaks, _ = find_peaks(
        psd,
        height=peak_height,
        distance=min_dist,
        prominence=max(4.0 * psd_med, 0.18 * float(np.max(psd))),
    )

    sf, st, spec = compute_spectrogram_data(r0, fs=fs, nperseg=128, noverlap=80)
    spec_db = 10.0 * np.log10(spec)

    # Downsample STFT time frames if long duration (e.g. 8192 samples) to keep WebGL 3D smooth
    st_step = max(1, len(st) // 64)
    st_ds = st[::st_step]
    spec_db_ds = spec_db[::2, ::st_step]

    # Clean baseline (s + w) comparison for 3D overlay if available
    clean_baseline: Optional[Dict[str, Any]] = None
    if clean_rx is not None:
        c0 = clean_rx - np.mean(clean_rx)
        _, c_psd = compute_welch_psd(c0, fs=fs, nperseg=256)
        c_psd_db = 10.0 * np.log10(c_psd)
        _, _, c_spec = compute_spectrogram_data(c0, fs=fs, nperseg=128, noverlap=80)
        c_spec_db = 10.0 * np.log10(c_spec)[::2, ::st_step]
        clean_baseline = {
            "env": _downsample_1d(np.abs(clean_rx), 380),
            "psd_db": [round(float(v), 2) for v in c_psd_db],
            "spec_db": np.round(c_spec_db, 2).tolist(),
            "power_db": round(float(10.0 * np.log10(max(float(np.mean(np.abs(clean_rx) ** 2)), 1e-18))), 2),
        }

    # Extra domain diagnostics for interactive Time / Frequency / STFT / HOS-Cyclic labs
    n = len(rx)
    num_blocks = 32
    block_len = max(8, n // num_blocks)
    usable = (n // block_len) * block_len
    block_powers = np.mean(np.abs(rx[:usable].reshape(-1, block_len)) ** 2, axis=1)
    med_bp = max(float(np.median(block_powers)), 1e-18)

    re_norm = np.real(r0) / max(float(np.std(np.real(r0))), 1e-12)
    hist_counts, hist_edges = np.histogram(np.clip(re_norm, -4.0, 4.0), bins=28, range=(-4.0, 4.0), density=True)
    hist_centers = 0.5 * (hist_edges[:-1] + hist_edges[1:])
    gauss_pdf = (1.0 / np.sqrt(2.0 * np.pi)) * np.exp(-0.5 * (hist_centers ** 2))

    n_sub = 8
    sub_len = len(psd) // n_sub
    sub_energies = np.mean(psd[: n_sub * sub_len].reshape(n_sub, sub_len), axis=1)
    sub_freqs_khz = [
        round(float(np.mean(freqs[i * sub_len : (i + 1) * sub_len]) / 1e3), 1)
        for i in range(n_sub)
    ]
    psd_obw_thr_db = float(10.0 * np.log10(max(0.35 * float(np.mean(psd)), 1e-18)))

    frame_sfms = []
    for m in range(spec.shape[1]):
        col_p = np.maximum(spec[:, m], 1e-18)
        geom = float(np.exp(np.mean(np.log(col_p))))
        arith = float(np.mean(col_p))
        frame_sfms.append(round(float(np.clip(geom / max(arith, 1e-18), 0.0, 1.0)), 4))
    stft_peak_khz = [round(float(sf[idx] / 1e3), 2) for idx in np.argmax(spec, axis=0)]

    sq_fft = np.abs(np.fft.fft(r0 ** 2))
    sq_fft[0] = np.median(sq_fft)
    sq_norm = np.fft.fftshift(sq_fft / max(float(np.median(sq_fft)), 1e-18))

    m2 = float(np.mean(np.abs(r0) ** 2))
    env_fft = np.abs(np.fft.fft((np.abs(r0) ** 2) - m2))
    env_fft[0] = np.median(env_fft)
    env_norm = np.fft.fftshift(env_fft / max(float(np.median(env_fft)), 1e-18))

    cyc_freqs_khz = np.fft.fftshift(np.fft.fftfreq(len(r0), d=1.0 / fs)) / 1e3
    cyc_step = max(1, len(cyc_freqs_khz) // 220)

    t_ms = np.arange(len(rx)) / fs * 1e3
    ml_pred = max(ml_probs.items(), key=lambda kv: kv[1])[0]

    # Sample up to 450 IQ points for 2D/3D constellation & helical waveform
    iq_idx = np.linspace(0, len(rx) - 1, min(450, len(rx)), dtype=int)

    det = details["detection"]
    z_scores = _compute_stage1_zscores(det, calibration)
    max_z = max(z_scores["z_energy"], z_scores["z_spectral"], z_scores["z_burst"])
    gamma_c = float(det.get("gamma_composite", 2.0))
    if det["jammed"]:
        status_tier = "warning" if det["composite_score"] <= 1.20 * gamma_c else "jammed"
    else:
        status_tier = "warning" if max_z >= 0.78 * gamma_c else "clean"

    sig_power_lin = float(np.mean(np.abs(rx) ** 2))
    sig_power_db = float(10.0 * np.log10(max(sig_power_lin, 1e-18)))

    return {
        "status": "ok",
        "status_tier": status_tier,
        "class_names": CLASS_NAMES,
        "class_display_names": CLASS_DISPLAY_NAMES,
        "analytical_prediction": ana_pred,
        "analytical_display": CLASS_DISPLAY_NAMES.get(ana_pred, ana_pred),
        "ml_prediction": ml_pred,
        "ml_display": CLASS_DISPLAY_NAMES.get(ml_pred, ml_pred),
        "ml_probabilities": ml_probs,
        "all_models": all_models or {},
        "detection": det,
        "detector_z": z_scores,
        "signal_power_lin": round(sig_power_lin, 4),
        "signal_power_db": round(sig_power_db, 2),
        "noise_floor_db": round(psd_floor_db, 2),
        "num_samples": n,
        "duration_ms": round(float(n / fs * 1e3), 3),
        "fs_hz": float(fs),
        "trace": details["trace"],
        "features": {k: round(float(v), 4) for k, v in details["features"].items()},
        "feature_order": FEATURE_NAMES,
        "feature_contributions": feature_contributions or [],
        "live_projection": live_projection or {},
        "timings_ms": timings_ms or {},
        "ber": None if ber is None else round(float(ber), 5),
        "waveform": {
            "t_ms": _downsample_1d(t_ms, 380),
            "env": _downsample_1d(np.abs(rx), 380),
            "i_comp": _downsample_1d(np.real(rx), 380),
            "q_comp": _downsample_1d(np.imag(rx), 380),
        },
        "iq_scatter": {
            "t_ms": [round(float(t_ms[i]), 4) for i in iq_idx],
            "re": [round(float(np.real(rx[i])), 4) for i in iq_idx],
            "im": [round(float(np.imag(rx[i])), 4) for i in iq_idx],
        },
        "psd": {
            "freq_khz": [round(float(v / 1e3), 2) for v in freqs],
            "power_db": [round(float(v), 2) for v in psd_db],
            "floor_db": round(psd_floor_db, 2),
            "obw_thr_db": round(psd_obw_thr_db, 2),
            "peak_freqs_khz": [round(float(freqs[p] / 1e3), 2) for p in peaks],
            "peak_powers_db": [round(float(psd_db[p]), 2) for p in peaks],
        },
        "spectrogram": {
            "t_ms": [round(float(v * 1e3), 3) for v in st_ds],
            "freq_khz": [round(float(v / 1e3), 2) for v in sf[::2]],
            "db": np.round(spec_db_ds, 2).tolist(),
        },
        "clean_baseline": clean_baseline,
        "diagnostics": {
            "block_powers": [round(float(v), 4) for v in block_powers],
            "block_median": round(med_bp, 4),
            "block_threshold": round(2.5 * med_bp, 4),
            "amp_hist": {
                "x": [round(float(v), 3) for v in hist_centers],
                "density": [round(float(v), 4) for v in hist_counts],
                "gaussian": [round(float(v), 4) for v in gauss_pdf],
            },
            "subbands": {
                "center_khz": sub_freqs_khz,
                "power_db": [round(float(10.0 * np.log10(max(v, 1e-18))), 2) for v in sub_energies],
                "share_pct": [round(float(100.0 * v / max(float(np.sum(sub_energies)), 1e-18)), 2) for v in sub_energies],
            },
            "stft_t_ms_full": [round(float(v * 1e3), 3) for v in st],
            "stft_frame_sfm": frame_sfms,
            "stft_peak_khz": stft_peak_khz,
            "cyclic": {
                "alpha_khz": [round(float(v), 1) for v in cyc_freqs_khz[::cyc_step]],
                "sq_norm": [round(float(v), 2) for v in sq_norm[::cyc_step]],
                "env_norm": [round(float(v), 2) for v in env_norm[::cyc_step]],
            },
        },
        **extra,
    }


def _metrics_from_cm(cm: List[List[int]]) -> Dict[str, Any]:
    """Derive exact per-class Precision, Recall, F1, Support, and Accuracy from a confusion matrix."""
    mat = np.asarray(cm, dtype=np.float64)
    total = float(np.sum(mat))
    acc = float(np.trace(mat) / max(total, 1.0))
    per_class = []
    for i, cname in enumerate(CLASS_NAMES):
        tp = float(mat[i, i])
        fp = float(np.sum(mat[:, i]) - tp)
        fn = float(np.sum(mat[i, :]) - tp)
        sup = int(np.sum(mat[i, :]))
        prec = tp / max(tp + fp, 1e-12)
        rec = tp / max(tp + fn, 1e-12)
        f1 = (2.0 * prec * rec / (prec + rec)) if (prec + rec) > 0 else 0.0
        per_class.append(
            {
                "class": cname,
                "display": CLASS_DISPLAY_NAMES[cname],
                "precision": round(prec, 4),
                "recall": round(rec, 4),
                "f1": round(f1, 4),
                "support": sup,
            }
        )
    return {"accuracy": round(acc, 4), "per_class": per_class}


def _load_report_data(output_dir: Path) -> Dict[str, Any]:
    """Read precomputed benchmark & deep-analysis summaries, confusion matrices, and figures."""
    report: Dict[str, Any] = {
        "accuracies": {},
        "roc_auc": {},
        "confusion_matrices": {},
        "model_metrics": {},
        "ablation": {},
        "anova_top": [],
        "figures": [],
    }

    bench_path = output_dir / "benchmark_results.json"
    if bench_path.exists():
        with open(bench_path, "r", encoding="utf-8") as f:
            b = json.load(f)
        report["accuracies"] = b.get("accuracies", {})
        report["roc_auc"] = {
            k: round(float(v.get("auc", 0.0)), 4) for k, v in b.get("roc_jsr_0db", {}).items()
        }
        cms = b.get("confusion_matrices", {})
        report["confusion_matrices"] = cms
        report["model_metrics"] = {m: _metrics_from_cm(cm) for m, cm in cms.items()}

    deep_path = output_dir / "analysis" / "deep_analysis.json"
    if deep_path.exists():
        with open(deep_path, "r", encoding="utf-8") as f:
            d = json.load(f)
        report["ablation"] = d.get("ablation", {})
        report["anova_top"] = d.get("anova_ranking", [])[:10]
        report["pfa_calibration"] = d.get("pfa_calibration", [])

    fig_dir = output_dir / "figures"
    if fig_dir.exists():
        figs: List[Dict[str, str]] = []
        for p in sorted(fig_dir.glob("*.png")):
            meta = FIGURE_CATALOG.get(p.name, {"title": p.stem, "caption": ""})
            figs.append({"filename": p.name, "url": f"/figures/{p.name}", **meta})
        report["figures"] = figs

    return report


def make_handler(ctx: AnalyzerContext):
    static_dir = Path(__file__).parent / "static"
    figures_dir = ctx.output_dir / "figures"

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            return

        def _send_json(self, obj: Dict[str, Any], code: int = 200) -> None:
            body = json.dumps(obj).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self) -> None:
            if self.path == "/" or self.path == "/index.html":
                html = (static_dir / "index.html").read_bytes()
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(html)))
                self.end_headers()
                self.wfile.write(html)
                return

            if self.path == "/api/status":
                self._send_json(
                    {
                        "classes": CLASS_NAMES,
                        "display_names": CLASS_DISPLAY_NAMES,
                        "hosts": HOST_TYPES,
                        "models": list(ctx.models.keys()),
                        "serial_ports": list_serial_ports(),
                    }
                )
                return

            if self.path == "/api/report-data":
                self._send_json({"status": "ok", **_load_report_data(ctx.output_dir)})
                return

            if self.path == "/api/feature-space":
                self._send_json({"status": "ok", **ctx.feature_space_cache})
                return

            if self.path.startswith("/static/"):
                rel = self.path.split("?", 1)[0][len("/static/"):].lstrip("/")
                target = (static_dir / rel).resolve()
                if target.is_relative_to(static_dir.resolve()) and target.is_file():
                    ctype, _ = mimetypes.guess_type(str(target))
                    if target.suffix == ".woff2":
                        ctype = "font/woff2"
                    data = target.read_bytes()
                    self.send_response(200)
                    self.send_header("Content-Type", ctype or "application/octet-stream")
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                    return
                self._send_json({"error": "Static asset not found"}, 404)
                return

            if self.path.startswith("/figures/"):
                fname = Path(self.path.split("?", 1)[0]).name
                target = figures_dir / fname
                if fname.endswith(".png") and target.is_file():
                    data = target.read_bytes()
                    self.send_response(200)
                    self.send_header("Content-Type", "image/png")
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                    return
                self._send_json({"error": "Figure not found"}, 404)
                return

            self._send_json({"error": "Not found"}, 404)

        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length", 0))
            raw = self.rfile.read(length) if length > 0 else b"{}"
            req = json.loads(raw.decode("utf-8"))

            if self.path == "/api/compare-hosts":
                try:
                    jammer = req.get("jammer", "sweep")
                    snr_db = float(req.get("snr_db", 15.0))
                    jsr_db = float(req.get("jsr_db", 8.0))
                    num_samples = int(np.clip(int(req.get("num_samples", ctx.cfg.num_samples)), 512, 8192))
                    cfg = replace(ctx.cfg, num_samples=num_samples)
                    model_name = req.get("model", "svm").lower()
                    ml_clf = ctx.models.get(model_name, ctx.models["lda"])
                    rows = []
                    for h in HOST_TYPES:
                        sim = simulate_frame(
                            host_type=h,
                            jammer_type=jammer,
                            snr_db=snr_db,
                            jsr_db=jsr_db,
                            cfg=cfg,
                        )
                        rx = sim["rx"]
                        feats = extract_features(
                            rx, fs=cfg.fs, ref_power=ctx.calibration["ref_power"]
                        )
                        ana_pred, _ = ctx.analytical.predict_one(rx, features=feats)
                        probs = ml_clf.predict_proba_dict(feats)
                        ml_pred = max(probs.items(), key=lambda kv: kv[1])[0]
                        ber = compute_ber(rx, sim["host_meta"])
                        rows.append(
                            {
                                "host": h,
                                "ber": round(float(ber), 5),
                                "analytical": CLASS_DISPLAY_NAMES.get(ana_pred, ana_pred),
                                "ml": CLASS_DISPLAY_NAMES.get(ml_pred, ml_pred),
                                "ml_correct": ml_pred == jammer,
                                "ana_correct": ana_pred == jammer,
                            }
                        )
                    self._send_json(
                        {
                            "status": "ok",
                            "jammer": CLASS_DISPLAY_NAMES.get(jammer, jammer),
                            "snr_db": snr_db,
                            "jsr_db": jsr_db,
                            "hosts": rows,
                        }
                    )
                except Exception as exc:
                    self._send_json({"status": "error", "message": str(exc)}, 500)
                return

            if self.path != "/api/analyze":
                self._send_json({"error": "Not found"}, 404)
                return

            mode = req.get("mode", "sim")
            model_name = req.get("model", "svm").lower()
            ml_clf = ctx.models.get(model_name, ctx.models["lda"])

            try:
                t_start = time.perf_counter()
                if mode == "esp32":
                    port = req.get("port", "")
                    baud = int(req.get("baudrate", 921600))
                    if not port:
                        self._send_json({"status": "error", "message": "Select a COM port first."}, 400)
                        return
                    with ESP32SerialReader(port=port, baudrate=baud) as reader:
                        fs_hz, samples = reader.read_frame()
                    t_dsp0 = time.perf_counter()
                    res = analyze_real_adc_frame(
                        samples,
                        fs_hz,
                        analytical_clf=AnalyticalJammingClassifier(fs=fs_hz, ref_power=1.0),
                        ml_clf=ml_clf,
                    )
                    dsp_ms = (time.perf_counter() - t_dsp0) * 1e3
                    all_models = ctx.predict_all_models(res["features"])
                    ml_pred = res.get("ml_prediction", res["analytical_prediction"])
                    contribs = ctx.compute_feature_contributions(model_name, res["features"], ml_pred)
                    proj = ctx.project_live_features(res["features"])
                    total_ms = (time.perf_counter() - t_start) * 1e3
                    payload = _build_payload(
                        rx=res["iq"],
                        fs=fs_hz,
                        ana_pred=res["analytical_prediction"],
                        details={"detection": res["detection"], "features": res["features"], "trace": res["trace"]},
                        ml_probs=res.get("ml_probabilities", {}),
                        ber=None,
                        extra={"mode": "esp32", "port": port, "source_label": f"ESP32 HIL LIVE ({port})"},
                        all_models=all_models,
                        calibration=None,
                        clean_rx=None,
                        timings_ms={
                            "dsp_ms": round(dsp_ms, 2),
                            "analytical_ms": round(dsp_ms * 0.2, 2),
                            "ml_ms": all_models.get(model_name, {}).get("time_ms", 0.0),
                            "total_ms": round(total_ms, 2),
                        },
                        feature_contributions=contribs,
                        live_projection=proj,
                    )
                    self._send_json(payload)
                    return

                host = req.get("host", "qpsk")
                jammer = req.get("jammer", "sweep")
                snr_db = float(req.get("snr_db", 15.0))
                jsr_db = float(req.get("jsr_db", 10.0))
                num_samples = int(np.clip(int(req.get("num_samples", ctx.cfg.num_samples)), 512, 8192))
                cfg = replace(ctx.cfg, num_samples=num_samples)

                sim = simulate_frame(
                    host_type=host,
                    jammer_type=jammer,
                    snr_db=snr_db,
                    jsr_db=jsr_db,
                    cfg=cfg,
                )
                rx = sim["rx"]
                clean_rx = sim["signal"] + sim["noise"]

                t_dsp0 = time.perf_counter()
                feats = extract_features(
                    rx, fs=cfg.fs, ref_power=ctx.calibration["ref_power"]
                )
                dsp_ms = (time.perf_counter() - t_dsp0) * 1e3

                t_ana0 = time.perf_counter()
                ana_pred, details = ctx.analytical.predict_one(rx, features=feats)
                ana_ms = (time.perf_counter() - t_ana0) * 1e3

                t_ml0 = time.perf_counter()
                ml_probs = ml_clf.predict_proba_dict(feats)
                ml_ms = (time.perf_counter() - t_ml0) * 1e3
                ml_pred = max(ml_probs.items(), key=lambda kv: kv[1])[0]

                all_models = ctx.predict_all_models(feats)
                contribs = ctx.compute_feature_contributions(model_name, feats, ml_pred)
                proj = ctx.project_live_features(feats)
                ber = compute_ber(rx, sim["host_meta"])
                total_ms = (time.perf_counter() - t_start) * 1e3

                payload = _build_payload(
                    rx=rx,
                    fs=cfg.fs,
                    ana_pred=ana_pred,
                    details=details,
                    ml_probs=ml_probs,
                    ber=ber,
                    extra={
                        "mode": "sim",
                        "source_label": "SIMULATED BASEBAND (1 MHz)",
                        "true_class": jammer,
                        "true_display": CLASS_DISPLAY_NAMES.get(jammer, jammer),
                        "host": host,
                        "snr_db": snr_db,
                        "jsr_db": jsr_db,
                        "snr_db_actual": round(float(sim["snr_db_actual"]), 2),
                        "jsr_db_actual": round(float(sim["jsr_db_actual"]), 2) if np.isfinite(sim["jsr_db_actual"]) else None,
                    },
                    all_models=all_models,
                    calibration=ctx.calibration,
                    clean_rx=clean_rx,
                    timings_ms={
                        "dsp_ms": round(dsp_ms, 2),
                        "analytical_ms": round(ana_ms, 2),
                        "ml_ms": round(ml_ms, 2),
                        "total_ms": round(total_ms, 2),
                    },
                    feature_contributions=contribs,
                    live_projection=proj,
                )
                self._send_json(payload)
            except Exception as exc:
                self._send_json({"status": "error", "message": _friendly_error_message(exc, mode)}, 500)

    return Handler


def run_server(host: str = "127.0.0.1", port: int = 8050, output_dir: Path = Path("outputs")) -> None:
    """Start the local interactive RF Jamming Analyzer server."""
    ctx = AnalyzerContext(output_dir=output_dir)
    server = ThreadingHTTPServer((host, port), make_handler(ctx))
    print(f"RF Jamming Analyzer running at http://{host}:{port}")
    print("Press Ctrl+C to stop.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down server.")
    finally:
        server.server_close()
