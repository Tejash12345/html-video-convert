document.addEventListener('DOMContentLoaded', () => {
  // Elements
  const form = document.getElementById('generator-form');
  const dropzone = document.getElementById('dropzone');
  const fileInput = document.getElementById('file-input');
  const fileDetails = document.getElementById('file-details');
  const fileNameText = document.getElementById('file-name-text');
  const fileSizeText = document.getElementById('file-size-text');
  const removeFileBtn = document.getElementById('remove-file-btn');

  const resolutionPreset = document.getElementById('resolution-preset');
  const customResGroup = document.getElementById('custom-resolution-group');
  const customWidth = document.getElementById('custom-width');
  const customHeight = document.getElementById('custom-height');

  const durationSlider = document.getElementById('duration-slider');
  const durationVal = document.getElementById('duration-val');

  const submitBtn = document.getElementById('submit-btn');
  const previewPlaceholder = document.getElementById('preview-placeholder');
  const progressContainer = document.getElementById('progress-container');
  const progressStatus = document.getElementById('progress-status');
  const progressPercentText = document.getElementById('progress-percent-text');
  const progressBarFill = document.getElementById('progress-bar-fill');
  const consoleLog = document.getElementById('console-log');

  const videoPreviewContainer = document.getElementById('video-preview-container');
  const previewPlayer = document.getElementById('preview-player');
  const downloadBtn = document.getElementById('download-btn');
  const resetBtn = document.getElementById('reset-btn');

  let selectedFile = null;
  let videoUrl = null;
  let maxUploadMb = 50;

  fetch('/api/health')
    .then((res) => res.json())
    .then((info) => { maxUploadMb = info.maxUploadMb || maxUploadMb; })
    .catch(() => {});

  // 1. Drag & Drop Handlers
  ['dragenter', 'dragover'].forEach(eventName => {
    dropzone.addEventListener(eventName, (e) => {
      e.preventDefault();
      dropzone.classList.add('dragover');
    }, false);
  });

  ['dragleave', 'drop'].forEach(eventName => {
    dropzone.addEventListener(eventName, (e) => {
      e.preventDefault();
      dropzone.classList.remove('dragover');
    }, false);
  });

  dropzone.addEventListener('drop', (e) => {
    const dt = e.dataTransfer;
    const files = dt.files;
    if (files.length > 0) {
      handleFileSelection(files[0]);
    }
  });

  fileInput.addEventListener('change', (e) => {
    if (e.target.files.length > 0) {
      handleFileSelection(e.target.files[0]);
    }
  });

  function handleFileSelection(file) {
    const ext = file.name.split('.').pop().toLowerCase();
    if (!['html', 'htm', 'zip'].includes(ext)) {
      alert('Only .html and .zip files are supported.');
      return;
    }

    selectedFile = file;
    fileNameText.textContent = file.name;
    fileSizeText.textContent = formatBytes(file.size);

    dropzone.classList.add('hidden');
    fileDetails.classList.remove('hidden');
    fileInput.required = false; // Bypass default validation since we have the file in variable
  }

  removeFileBtn.addEventListener('click', () => {
    selectedFile = null;
    fileInput.value = '';
    fileInput.required = true;
    fileDetails.classList.add('hidden');
    dropzone.classList.remove('hidden');
  });

  function formatBytes(bytes, decimals = 2) {
    if (bytes === 0) return '0 Bytes';
    const k = 1024;
    const dm = decimals < 0 ? 0 : decimals;
    const sizes = ['Bytes', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
  }

  // 2. Resolution Preset selection
  resolutionPreset.addEventListener('change', (e) => {
    if (e.target.value === 'custom') {
      customResGroup.classList.remove('hidden');
    } else {
      customResGroup.classList.add('hidden');
    }
  });

  // 3. Duration Slider updates
  durationSlider.addEventListener('input', (e) => {
    durationVal.textContent = parseFloat(e.target.value).toFixed(1) + 's';
  });

  // 4. Form Submission & Generation
  form.addEventListener('submit', async (e) => {
    e.preventDefault();

    if (!selectedFile) {
      alert('Please upload an HTML or ZIP file first.');
      return;
    }

    // Disable UI
    submitBtn.disabled = true;
    submitBtn.querySelector('span').textContent = 'Processing...';

    // Set view states
    previewPlaceholder.classList.add('hidden');
    videoPreviewContainer.classList.add('hidden');
    progressContainer.classList.remove('hidden');

    // Clear logs
    consoleLog.innerHTML = '';
    writeLog('Initializing generation request...', 'info');

    // Get parameters
    let width = 1920;
    let height = 1080;
    const preset = resolutionPreset.value;

    if (preset === 'custom') {
      width = parseInt(customWidth.value, 10) || 1920;
      height = parseInt(customHeight.value, 10) || 1080;
    } else {
      const parts = preset.split('x');
      width = parseInt(parts[0], 10);
      height = parseInt(parts[1], 10);
    }

    const duration = parseFloat(durationSlider.value);
    const fps = parseInt(form.querySelector('input[name="fps"]:checked').value, 10);
    const deviceMode = document.getElementById('device-mode').value;
    const renderQuality = document.getElementById('render-quality').value;
    const hideSelectors = document.getElementById('hide-selectors').value;

    // Prepare FormData
    const formData = new FormData();
    formData.append('file', selectedFile);
    formData.append('width', width);
    formData.append('height', height);
    formData.append('duration', duration);
    formData.append('fps', fps);
    formData.append('deviceMode', deviceMode);
    formData.append('renderQuality', renderQuality);
    formData.append('hideSelectors', hideSelectors);

    try {
      if (selectedFile.size > maxUploadMb * 1024 * 1024) {
        throw new Error(`The file is too large. The limit is ${maxUploadMb} MB.`);
      }
      writeLog(`Uploading ${selectedFile.name} (${formatBytes(selectedFile.size)})...`, 'info');
      writeLog(`Target resolution: ${width}x${height} @ ${fps}fps, Duration: ${duration}s`, 'accent');

      const response = await postRender(formData);
      const video = await readRenderStream(response);
      showVideo(video, selectedFile ? selectedFile.name : 'video');
    } catch (err) {
      writeLog(`Error: ${err.message}`, 'error');
      progressStatus.textContent = 'Failed to generate video.';
    } finally {
      submitBtn.disabled = false;
      submitBtn.querySelector('span').textContent = 'Render Video';
    }
  });

  // 5. Rendering request. Progress and the finished video arrive on the same response.
  async function postRender(formData) {
    for (;;) {
      const headers = {};
      const key = sessionStorage.getItem('accessKey');
      if (key) headers['X-Access-Key'] = key;
      const response = await fetch('/api/generate', { method: 'POST', body: formData, headers });
      if (response.ok) return response;

      if (response.status === 401) {
        sessionStorage.removeItem('accessKey');
        const entered = window.prompt(key ? 'That access key was not accepted. Try again:' : 'Enter the access key to render videos:');
        if (entered) {
          sessionStorage.setItem('accessKey', entered.trim());
          continue;
        }
      }
      // Errors from the hosting platform are not JSON
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error || `The server answered with an error (${response.status}).`);
    }
  }

  async function readRenderStream(response) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let pending = new Uint8Array(0);

    for (;;) {
      const newline = pending.indexOf(10);
      if (newline === -1) {
        const { done, value } = await reader.read();
        if (done) throw new Error('The connection closed before the video was finished.');
        const joined = new Uint8Array(pending.length + value.length);
        joined.set(pending);
        joined.set(value, pending.length);
        pending = joined;
        continue;
      }

      const data = JSON.parse(decoder.decode(pending.subarray(0, newline)));
      pending = pending.slice(newline + 1);
      if (data.type === 'error') throw new Error(data.message);
      if (data.type === 'progress') updateProgress(data.percent, data.message);
      if (data.type === 'done') {
        updateProgress(98, `Downloading video (${formatBytes(data.size)})...`);
        const chunks = [pending];
        let received = pending.length;
        while (received < data.size) {
          const { done, value } = await reader.read();
          if (done) throw new Error('The connection closed before the video was fully downloaded.');
          chunks.push(value);
          received += value.length;
        }
        return new Blob(chunks, { type: 'video/mp4' });
      }
    }
  }

  function updateProgress(percent, message) {
    progressBarFill.style.width = `${percent}%`;
    progressPercentText.textContent = `${percent}%`;
    progressStatus.textContent = message;
    writeLog(message, 'info');
  }

  function showVideo(video, sourceName) {
    if (videoUrl) URL.revokeObjectURL(videoUrl);
    videoUrl = URL.createObjectURL(video);
    updateProgress(100, 'Completed!');

    previewPlayer.src = videoUrl;
    previewPlayer.play().catch(() => {}); // autoplay may be blocked
    downloadBtn.href = videoUrl;
    downloadBtn.download = `${sourceName.replace(/\.[^.]+$/, '')}.mp4`;

    progressContainer.classList.add('hidden');
    videoPreviewContainer.classList.remove('hidden');
    downloadBtn.click();
  }

  // 6. Console logger helper
  function writeLog(text, type = 'info') {
    const line = document.createElement('div');
    line.className = `console-line console-line-${type}`;

    const timestamp = new Date().toLocaleTimeString();
    line.textContent = `[${timestamp}] ${text}`;

    consoleLog.appendChild(line);
    // Auto-scroll console
    consoleLog.scrollTop = consoleLog.scrollHeight;
  }

  resetBtn.addEventListener('click', () => {
    // Clear video element
    if (previewPlayer) {
      previewPlayer.removeAttribute('src');
      previewPlayer.load();
    }

    // Clear file selection
    selectedFile = null;
    fileInput.value = '';
    fileInput.required = true;
    fileDetails.classList.add('hidden');
    dropzone.classList.remove('hidden');

    // Restore views
    videoPreviewContainer.classList.add('hidden');
    progressContainer.classList.add('hidden');
    previewPlaceholder.classList.remove('hidden');

    progressBarFill.style.width = '0%';
    progressPercentText.textContent = '0%';

    // Reset form values
    form.reset();
    customResGroup.classList.add('hidden');
    durationVal.textContent = '5.0s';
  });
});
