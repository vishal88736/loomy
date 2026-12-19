/* global rrwebReplay */
const viewer = document.querySelector("#viewer");
const toggle = document.querySelector("#toggle");
const seek = document.querySelector("#seek");
const status = document.querySelector("#status");

function render(events) {
  const replay = new rrwebReplay.Replayer(events, { root: viewer, showWarning: false, mouseTail: false });
  const { totalTime } = replay.getMetaData();
  let playing = false;
  const resize = () => {
    const { width, height } = replay.iframe;
    if (!Number(width) || !Number(height)) return;
    const scale = Math.min(viewer.clientWidth / Number(width), viewer.clientHeight / Number(height), 1);
    viewer.querySelector(".replayer-wrapper").style.transform = `translate(-50%, -50%) scale(${scale})`;
  };
  replay.on("resize", resize);
  new ResizeObserver(resize).observe(viewer);
  function updateToggle(next) {
    playing = next;
    toggle.textContent = playing ? "Pause" : "Play";
  }
  replay.on("finish", () => {
    updateToggle(false);
    seek.value = String(totalTime);
  });
  toggle.onclick = () => {
    if (playing) replay.pause();
    else replay.play(Number(seek.value) >= totalTime ? 0 : Number(seek.value));
    updateToggle(!playing);
  };
  seek.oninput = () => {
    if (playing) replay.play(Number(seek.value));
    else replay.pause(Number(seek.value));
  };
  setInterval(() => { if (playing) seek.value = String(replay.getCurrentTime()); }, 140);
  replay.pause(0);
  seek.max = String(Math.max(1, totalTime));
  seek.disabled = toggle.disabled = totalTime <= 0;
  status.textContent = `${Math.round(totalTime / 1000)} s`;
}

window.addEventListener("message", function receive(event) {
  if (event.source !== parent || event.origin !== location.origin || event.data?.type !== "loomy-replay") return;
  window.removeEventListener("message", receive);
  try { render(event.data.events); }
  catch { status.textContent = "This recording could not be played."; }
});
