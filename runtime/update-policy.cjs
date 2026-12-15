function canAutoInstall({ platform, packaged, downloaded, enabled, windowVisible, idleSeconds, jobs, settingsWriting, quitting }) {
  return platform === 'win32' && packaged && downloaded && enabled && !windowVisible && idleSeconds >= 300 && !settingsWriting && !quitting && ![...jobs].some(job => job.busy || job.pending)
}
module.exports = { canAutoInstall }
