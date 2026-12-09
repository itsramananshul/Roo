/**
 * @public
 * Roo's launch video and its poster frame, bundled in the extension
 * (apps/app/public/media) so they play offline. Paths are relative to the
 * extension root; resolve them with chrome.runtime.getURL. Rendered from the
 * RooLaunch composition in packages/onboarding-video.
 */
export const ROO_LAUNCH_VIDEO_URL = '/media/roo-launch.mp4'

/**
 * @public
 */
export const ROO_LAUNCH_POSTER_URL = '/media/roo-launch-poster.png'

/**
 * @public
 * WebVTT captions for the launch video's narration.
 */
export const ROO_LAUNCH_CAPTIONS_URL = '/media/roo-launch.vtt'
