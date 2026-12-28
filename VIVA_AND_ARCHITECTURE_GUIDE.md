# 3rd-Year ECE Study, Architecture & Viva Guide
**Project:** *Detection and Classification of RF Jamming Using Signal Processing & Statistical Analysis*

This guide explains **how the entire 3D RF Jamming Platform works internally** using standard 3rd-year Electronics & Communication Engineering (ECE) concepts—without complex frameworks or black-box shortcuts.

---

## 1. Software Architecture (Simple & Modular)

Why we chose **Python `http.server` + Vanilla JS + Plotly WebGL + KaTeX** instead of React/Node/Webpack:
- Zero build tools or `node_modules`—you can edit any Python or HTML/JS file and refresh the browser immediately.
- All DSP, detection, feature extraction, and ML math stay in clean Python functions inside `jam_detect/`.
- The browser only receives JSON arrays from `app/server.py` and draws interactive 2D/3D charts.

### End-to-End Pipeline Block Diagram

```text
[1. Signal Generation / Capture]
   jam_detect/signals/hosts.py      -> generate_qpsk(), generate_ofdm(), generate_dsss()
   jam_detect/signals/jammers.py    -> add_awgn(), generate_jammer(), simulate_frame()
   jam_detect/hardware/esp32_serial -> ESP32SerialReader.read_frame(), parse_adc_frame_line()
                 │
                 ▼  complex baseband IQ array r[n] = s[n] + w[n] + j[n]
[2. Signal Processing & Transforms]
   jam_detect/dsp/features.py       -> real_to_analytic_iq() (Hilbert for ESP32)
                                    -> compute_welch_psd(), compute_spectrogram_data()
                 │
                 ▼  1D PSD, 2D STFT spectrogram S(t, f), zero-mean r0[n]
[3. 18-Feature DSP Extraction]
   jam_detect/dsp/features.py       -> extract_features()
                                       Time (6) + Welch PSD (6) + STFT (3) + HOS/Cyclic (3)
                 │
                 ▼  18-element feature dictionary
[4. Stage-1 Detection (H0 vs. H1)]
   jam_detect/dsp/detectors.py      -> energy_statistic(), spectral_peak_statistic(),
                                       block_burst_statistic(), jarque_bera_statistic(),
                                       composite_detection_score(), detect_jamming()
                 │
                 ▼  H0 (Clean) or H1 (Jammed) + Z-scores
[5. Stage-2 Dual Classification + BER]
   jam_detect/classifiers/analytical.py -> AnalyticalJammingClassifier.predict_one()
   jam_detect/classifiers/ml_models.py  -> StatisticalMLClassifier (LDA, GNB, RBF-SVM, RF)
   jam_detect/signals/jammers.py        -> compute_ber() (demodulates QPSK/OFDM/DSSS)
                 │
                 ▼  JSON payload via HTTP POST /api/analyze
[6. 3D WebGL & 2D Interactive Visualization]
   app/server.py                    -> AnalyzerContext, _build_payload(), make_handler()
   app/static/index.html + app.js   -> renderHero3D(), renderTime3D(), renderFreq3D(),
                                       renderStft3D(), renderFeatureSpace3D(), renderClassifyTab()
```

### How Data Flows Between Blocks
1. When you move a slider or click **Capture & Analyze Frame**, `runIteration()` in `app/static/app.js` sends a small JSON request (`host`, `jammer`, `snr_db`, `jsr_db`, `num_samples`, `model`) to `POST /api/analyze`.
2. `app/server.py` calls `simulate_frame(...)` (or `ESP32SerialReader.read_frame()` in ESP32 HIL mode) to get the raw IQ samples $r[n]$.
3. `extract_features()` computes all **18 DSP features**, `detect_jamming()` runs the **Stage-1 $H_0/H_1$ test**, and both `AnalyticalJammingClassifier` and `StatisticalMLClassifier` classify the frame.
4. `_build_payload()` packages the waveform, Welch PSD, STFT spectrogram matrix, clean baseline ($s+w$), real feature attributions, and 3D PCA projection into JSON.
5. `app.js` passes those real arrays directly to Plotly WebGL (`renderHero3D`, `renderTime3D`, `renderFreq3D`, `renderStft3D`, `renderFeatureSpace3D`) and 2D Canvas plots.

---

## 2. Every 3D & Interactive Visualization Explained

### A. 3D RF Spectrum Environment (`renderHero3D` in `app/static/app.js`)
1. **What is displayed:** A live 3D surface (or waterfall) of signal power across both time and frequency, with optional overlays for the unjammed clean signal ($s+w$), the $25\%$ noise floor plane, and vertical CFAR peak pins.
2. **Axes:**
   - **X-axis:** Time $t$ (ms).
   - **Y-axis:** Baseband Frequency $f$ (kHz, from $-500\,\text{kHz}$ to $+500\,\text{kHz}$ at $f_s = 1\,\text{MHz}$).
   - **Z-axis & Color:** Power Spectral Density $10\log_{10}|X(t,f)|^2$ (dB).
3. **Data source:** `spectrogram.db` from `compute_spectrogram_data()` in `jam_detect/dsp/features.py` (using `scipy.signal.stft` with `nperseg=128`, `noverlap=80`), plus `clean_baseline.spec_db` and `psd.peak_freqs_khz`.
4. **DSP Operation:** Short-Time Fourier Transform (STFT):
   $$X(m, f) = \sum_{n} r[n]\,w[n - mH]\,e^{-j 2\pi f n}$$
5. **What you observe when jammed:**
   - **Clean ($H_0$):** Low flat signal concentrated in the host signal's occupied band.
   - **Barrage Noise:** The entire $(t, f)$ surface rises uniformly like a raised plateau.
   - **Partial-Band Noise:** A raised rectangular ridge spanning only $15\text{–}40\%$ of the frequency axis.
   - **Single-Tone (CW):** One razor-sharp vertical wall running straight along time at a single $f_0$, tagged by a green CFAR peak pin.
   - **Multi-Tone (Comb):** $3\text{–}6$ parallel sharp walls across frequency.
   - **Sweep (Chirp):** A **diagonal ridge** slicing linearly across both time and frequency.
   - **Pulsed Burst:** Tall mountain walls appearing only during $12\text{–}32\%$ of the time slots, dropping down to the clean host floor between bursts.
   - **Modulated Jammer:** A localized ridge shaped like a digitally filtered QPSK/BPSK channel.
6. **Why it helps:** Shows all three dimensions ($t, f, \text{power}$) together so you never confuse a sweeping chirp with stationary partial-band noise, or a short pulse with continuous noise.

### B. 3D Time-Domain Complex Helix (`renderTime3D`)
1. **What is displayed:** The complex baseband signal $r[n] = I[n] + j\,Q[n]$ plotted as a 3D trajectory moving forward in time.
2. **Axes:** **X-axis:** Time (ms), **Y-axis:** In-Phase $I = \text{Re}\{r[n]\}$, **Z-axis:** Quadrature $Q = \text{Im}\{r[n]\}$.
3. **Data source:** `iq_scatter` samples from `rx` in `app/server.py`.
4. **DSP Operation:** Direct complex envelope representation $r[n] = |r[n]|e^{j\theta[n]}$.
5. **Observation:** A Single-Tone CW jammer forms a clean circular helix whose radius grows with JSR; Barrage noise turns the helix into a chaotic 3D cloud; Pulsed jamming expands and contracts the helix radius abruptly in bursts.

### C. 3D Dual-Layer Frequency Spectrum (`renderFreq3D`)
1. **What is displayed:** Side-by-side 3D ribbon comparison of the **Clean Baseline PSD** ($y=0$) vs. the **Jammed Observed PSD** ($y=1$) and the $25\%$ noise floor line.
2. **Axes:** **X-axis:** Frequency (kHz), **Y-axis:** Signal Layer (`0 = Clean`, `1 = Observed`), **Z-axis:** Power Spectral Density (dB).
3. **Data source:** `psd.power_db` and `clean_baseline.psd_db` computed via `compute_welch_psd()` (`scipy.signal.welch`, `nperseg=256`).
4. **DSP Operation:** Welch's averaged periodogram reduces variance in spectral estimation:
   $$\hat{P}_{\text{Welch}}(f) = \frac{1}{L}\sum_{l=0}^{L-1} \frac{1}{U}\left|\sum_{n=0}^{M-1} r_l[n]w[n]e^{-j 2\pi f n}\right|^2$$
5. **Observation:** Directly reveals *how much* excess spectral power the jammer added above the original QPSK/OFDM/DSSS spectrum.

### D. 3D STFT + Peak Sweep Ridge (`renderStft3D` & `cTrack`)
1. **What is displayed:** 3D STFT power surface topped with a cyan trajectory line $\hat{f}_p[m] = \arg\max_f |X(m, f)|^2$, paired with a 2D plot of $\hat{f}_p[m]$ and per-frame Spectral Flatness $\text{SFM}(S[:, m])$.
2. **Axes:** **X:** Time (ms), **Y:** Frequency (kHz), **Z:** STFT Power (dB).
3. **Observation:** For a **Sweep (Chirp)**, the cyan peak line slopes smoothly from one side of the band to the other (`sweep_consistency` $\to 1.0$) while per-frame SFM stays low ($< 0.15$).

### E. 3D Feature-Space Projection & 18-Feature Radar (`renderFeatureSpace3D` & `renderRadarChart`)
1. **What is displayed:**
   - **3D Feature Space:** `400` real held-out frames from `outputs/test_features.npz` color-coded by all 8 classes, plus a white diamond showing the **live frame** inside the feature space!
   - **18-Axis Radar Chart:** Live normalized features vs. the Clean $H_0$ centroid polygon.
   - **Z-Score Heatmap:** Compares the standardized 18-feature signature of all 8 class centroids against the live frame.
2. **Axes (3D PCA mode):** **X:** $\text{PC}_1$, **Y:** $\text{PC}_2$, **Z:** $\text{PC}_3$ computed by `StandardScaler` + `PCA(n_components=3)` in `AnalyzerContext._init_feature_space()`. (You can also switch to physical axes like `SFM × Duty Ratio × Sweep Consistency` or `|C42| × SFM × Kurtosis`).
3. **Observation:** Clean and Barrage sit in distinct clusters; when you inject a jammer, the live white diamond jumps from the green Clean cluster directly into the active jammer's cluster—showing *why* RBF-SVM and LDA achieve **99.25%** / **97.25%** accuracy.

---

## 3. Connection to DSP Theory & Key Equations

| DSP / Statistical Tool | Mathematical Equation | Engineering Role in Jamming Detection |
|---|---|---|
| **CFAR Energy Statistic** | $T_E = \frac{\frac{1}{N}\sum_{n=0}^{N-1}\|r[n]\|^2}{P_{\text{ref}}}$ | Catches wideband energy increases (Barrage). Fails alone when jammer is narrowband or low-duty. |
| **Spectral-Max GLRT** | $T_{\text{spec}} = 10\log_{10}\!\left(\frac{\max_k P_{\text{Welch}}[k]}{P_{25\%\text{-floor}}}\right)$ | Detects sharp narrowband spikes (Single-Tone, Multi-Tone) even at negative total JSR. |
| **32-Block Burst Ratio** | $T_{\text{burst}} = 10\log_{10}\!\left(\frac{\max_b P_b}{\text{median}_b P_b}\right)$ | Isolates short-duration **Pulsed** bursts whose average frame power looks normal. |
| **Composite Detector** | $T_{\text{comp}} = \max(Z_E,\; 0.85 Z_{\text{spec}},\; 0.90 Z_{\text{burst}}) \gtrless \gamma_{\text{comp}}$ | Combines all three z-scored detectors calibrated to a false-alarm rate $P_{fa} = 0.05$. |
| **Spectral Flatness (SFM)** | $\text{SFM} = \frac{\exp\!\left(\frac{1}{K}\sum_{k=1}^K \ln P_k\right)}{\frac{1}{K}\sum_{k=1}^K P_k}$ | Ratio of geometric mean to arithmetic mean: $\approx 1$ for flat white **Barrage**, $\ll 0.1$ for **Tones**. |
| **Complex Excess Kurtosis** | $\kappa_e = \frac{\mathbb{E}[\|r_0\|^4]}{(\mathbb{E}[\|r_0\|^2])^2} - 2$ | $0$ for complex Gaussian noise, $-1$ for constant-envelope CW, $> 1.5$ for **Pulsed** spikes. |
| **4th-Order Cumulants** | $C_{40} = \mathbb{E}[r_0^4] - 3c_{20}^2,\quad C_{42} = m_4 - \|c_{20}\|^2 - 2m_2^2$ | Theoretically $0$ for Gaussian noise (**Barrage / Partial-Band**), non-zero for **Modulated BPSK/QPSK**. |
| **Cyclostationary FFT** | $\text{Cyclic Ratio} = \log_{10}\!\left(\max\!\left\{\frac{\max\|\mathcal{F}\{r_0^2\}\|}{\text{med}},\; \frac{\max\|\mathcal{F}\{\|r_0\|^2-m_2\}\|}{\text{med}}\right\}\right)$ | Reveals hidden carrier ($2f_0$) and symbol-rate ($1/T_s$) periodicities of **Modulated** jammers. |
| **DSSS Processing Gain** | $G_p = 10\log_{10}(\text{SF}) = 10\log_{10}(7) \approx 8.45\,\text{dB}$ | Barker-7 despreading suppresses narrowband and barrage jammers, slashing BER. |

---

## 4. Module-by-Module Viva Preparation

### Module 1: Signal Generation (`jam_detect/signals/hosts.py` & `jammers.py`)
- **Why useful:** Creates controlled ground-truth RF links (`QPSK`, `OFDM`, `DSSS`) and calibrated jammers (`r = s + w + j`) to test detectors across exact $\text{SNR}$ and $\text{JSR}$ values.
- **Expected observation:** Increasing $\text{JSR}$ raises `BER` sharply for QPSK and OFDM, whereas DSSS keeps BER low because of $8.45\,\text{dB}$ spreading gain.
- **5 Viva Questions & Short Answers:**
  1. *Q: What is the difference between SNR and JSR?*  
     **A:** SNR is signal-to-thermal-noise power ratio ($10\log_{10}(P_s/P_w)$); JSR is jammer-to-signal power ratio ($10\log_{10}(P_j/P_s)$).
  2. *Q: Why do we use Root-Raised-Cosine (RRC) pulse shaping in QPSK?*  
     **A:** To limit signal bandwidth and prevent Inter-Symbol Interference (ISI) when matched-filtered at the receiver.
  3. *Q: Why does OFDM use a Cyclic Prefix (CP)?*  
     **A:** To absorb multipath delay spread and preserve orthogonality between FFT subcarriers (here $N_{\text{FFT}}=64$, $\text{CP}=16$).
  4. *Q: Why is DSSS more resistant to Single-Tone and Barrage jamming?*  
     **A:** The receiver correlates with the 7-chip Barker code, spreading narrowband jammer energy out while collapsing the desired signal, giving $G_p = 10\log_{10}(7) \approx 8.45\,\text{dB}$.
  5. *Q: How do you distinguish simulated data from ESP32 hardware data in the UI?*  
     **A:** The header badge switches between `SIMULATED BASEBAND (1 MHz)` and `ESP32 HARDWARE-IN-THE-LOOP`, and BER shows `ESP32 HIL` since the ADC captures un-synchronized real analog frames.

### Module 2: Stage-1 Detection (`jam_detect/dsp/detectors.py`)
- **Why useful:** Decides whether a frame is clean ($H_0$) or jammed ($H_1$) while bounding false alarms via CFAR calibration.
- **5 Viva Questions & Short Answers:**
  1. *Q: What does CFAR mean?*  
     **A:** Constant False Alarm Rate—thresholds are calibrated on clean $H_0$ frames so the false-alarm probability stays near a chosen target (e.g., $P_{fa} = 0.05$).
  2. *Q: Why does a standalone energy detector fail at low JSR?*  
     **A:** Receiver gain/noise-floor uncertainty (*SNR wall*) masks small total-power shifts, and narrowband/pulsed jammers contribute little average power.
  3. *Q: How does Spectral-Max GLRT catch a weak Single-Tone jammer?*  
     **A:** It compares the highest Welch PSD bin against the 25th-percentile spectral floor, spotting narrowband spikes even when total frame energy barely changes.
  4. *Q: What does the Jarque–Bera test check?*  
     **A:** It tests deviation from Gaussianity using sample skewness and kurtosis; pulsed bursts deviate strongly from Gaussianity.
  5. *Q: Why does the composite detector take the maximum of three weighted z-scores?*  
     **A:** Taking $\max(Z_E, 0.85 Z_{\text{spec}}, 0.90 Z_{\text{burst}})$ ensures wideband, narrowband, and bursty jammers each have a dedicated trigger path.

### Module 3: 18-Feature Extraction (`jam_detect/dsp/features.py`)
- **Why useful:** Compresses 2048 noisy IQ samples into 18 physically meaningful statistics spanning Time, Frequency, STFT, and HOS/Cyclostationary domains.
- **5 Viva Questions & Short Answers:**
  1. *Q: Why use Welch PSD instead of a single raw FFT?*  
     **A:** A raw periodogram has high variance; Welch's method averages overlapping windowed segments to give a smooth, reliable spectrum estimate.
  2. *Q: Why can't Time + Welch PSD alone classify a Linear Chirp Sweep?*  
     **A:** Welch PSD averages over the whole frame, smearing the moving chirp so it looks like Partial-Band Noise. STFT preserves time resolution so we see a narrowband peak sweeping linearly.
  3. *Q: How does Spectral Flatness (SFM) separate Barrage from Single-Tone?*  
     **A:** Flat white noise has geometric mean $\approx$ arithmetic mean ($\text{SFM} \approx 1$), while a sharp tone has a huge arithmetic peak and low geometric mean ($\text{SFM} \ll 0.1$).
  4. *Q: Why do we need 4th-order cumulants ($|C_{40}|, |C_{42}|$)?*  
     **A:** Gaussian noise has zero 4th-order cumulants, whereas digitally modulated BPSK/QPSK signals have non-zero cumulants—separating Modulated jammers from Gaussian Partial-Band noise.
  5. *Q: What is the Hilbert transform doing in `real_to_analytic_iq()`?*  
     **A:** The ESP32 ADC only samples real voltages $x[n]$; the Hilbert transform reconstructs the imaginary quadrature component $\mathcal{H}\{x[n]\}$ to form analytic complex IQ.

### Module 4: Analytical & ML Classification (`analytical.py`, `ml_models.py`)
- **Why useful:** Pairs a transparent, rule-based engineering baseline (**84.00%**) with statistical ML classifiers (**97.25%–99.25%**) to handle noisy transition regimes.
- **5 Viva Questions & Short Answers:**
  1. *Q: Why build an Analytical Decision Tree if ML has higher accuracy?*  
     **A:** The analytical tree is 100% white-box and explainable—every decision maps directly to a physical threshold and produces a human-readable trace.
  2. *Q: Why does ML (RBF-SVM: 99.25%, LDA: 97.25%) outperform fixed rules (84.00%)?*  
     **A:** At low JSR ($0\text{–}8\,\text{dB}$), host signal energy blurs single-feature thresholds; ML classifiers combine all 18 standardized features simultaneously.
  3. *Q: Why do we standardize features with `StandardScaler` before LDA/SVM?*  
     **A:** Features have vastly different scales (e.g., `cfar_peak_count` vs. `peak_to_median_psd_db` in dB); standardization gives every feature zero mean and unit variance.
  4. *Q: How do we compute Precision, Recall, and $F_1$-Score?*  
     **A:** $\text{Precision} = \frac{TP}{TP+FP}$, $\text{Recall} = \frac{TP}{TP+FN}$, and $F_1 = \frac{2\cdot\text{Precision}\cdot\text{Recall}}{\text{Precision}+\text{Recall}}$ directly from the $8\times 8$ confusion matrix.
  5. *Q: What does the Domain Ablation study prove?*  
     **A:** Time-domain alone achieves only $66.8\%$ (LDA) / $80.5\%$ (SVM), rising monotonically to $97.8\%$ / $100.0\%$ when Frequency, STFT, and HOS/Cyclic features are added—proving multi-domain fusion is mathematically necessary.

---

## 5. How to Run, Test & Troubleshoot

### Running the Application
```cmd
cd C:\Users\Tarun\Downloads\DMC\RF-Jamming-Detection-Classification-Analyzer
pip install -r requirements.txt
python main.py demo
```
Open `http://127.0.0.1:8050` in Chrome or Edge.

### Testing Each Module
- **Unit tests (signals, DSP, detectors, classifiers, ESP32 parser):**
  ```cmd
  pytest -v
  ```
- **Regenerate benchmark confusion matrices, ROC curves, and figures:**
  ```cmd
  python main.py benchmark
  python main.py deep-analysis
  ```

### Common Errors & Fixes
1. **`No such file or directory: 'requirements.txt'`**  
   *Fix:* You ran `pip` from `C:\Users\Tarun>`. Always `cd` into the project directory first.
2. **Old UI or missing 3D plots after updating files**  
   *Fix:* Press `Ctrl + Shift + R` in the browser to hard-refresh cached JS/CSS, and confirm `python main.py demo` was restarted.
3. **`Address already in use` on port 8050**  
   *Fix:* Another terminal is already running `main.py demo`. Close it with `Ctrl + C` or launch on another port: `python main.py demo --port 8051`.
4. **ESP32 serial error (`Select a COM port first` or `Access denied`)**  
   *Fix:* Close Arduino Serial Monitor (only one program can open a COM port at a time), click **Refresh Serial Ports**, and verify baud rate is `921600`.
5. **Blank LaTeX formulas (`$...$`)**  
   *Fix:* Ensure `app/static/vendor/katex/` exists and you opened `http://127.0.0.1:8050` via `python main.py demo` (not by double-clicking `index.html` as a `file://` URL).
