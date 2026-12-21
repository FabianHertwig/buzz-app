/** Ends a script animation for good. WebKit keeps an animation, and the
 * element it moves, for as long as the animation has a timeline, even after
 * `cancel()` and after the element has left the document. Without a timeline
 * the collector can free both. */
export function releaseAnimation(animation: Animation | null | undefined) {
  if (!animation) return;
  animation.cancel();
  animation.timeline = null;
}
