/**
 * No zoom in the app on touch devices: the viewport in index.html says
 * maximum-scale=1 and user-scalable=no, which Android and the zoom of iOS into a focused field follow. iOS still lets
 * two fingers zoom since iOS 10; its own gesture events are stopped here. A double tap does not zoom because of
 * touch-action: manipulation (ergando.css). The zoom of the system's accessibility settings keeps working, and a
 * desktop (no touch points) keeps its pinch on the trackpad.
 */
export function preventZoom(target: Document = document): void {
  if (!(navigator.maxTouchPoints > 0)) return;
  const stop = (event: Event) => event.preventDefault();
  for (const type of ["gesturestart", "gesturechange", "gestureend"]) target.addEventListener(type, stop, { passive: false });
  // A second bolt: while two fingers zoom, iOS reports a scale other than 1 on the touches
  target.addEventListener(
    "touchmove",
    (event) => {
      const scale = (event as TouchEvent & { scale?: number }).scale;
      if (typeof scale === "number" && scale !== 1) event.preventDefault();
    },
    { passive: false },
  );
}
