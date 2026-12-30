// The stack map from the keyboard. A canvas is one element to the browser: without
// this, a file on the map could be reached by mouse or by typing its name, nothing
// else. Arrows walk to the nearest file that way, Enter opens it, + and − zoom, and
// each file reached is read out (its name and path).

const DIRS = { ArrowRight: [1, 0], ArrowLeft: [-1, 0], ArrowDown: [0, 1], ArrowUp: [0, -1] };

/** The nearest node in a direction: straight ahead counts most, sideways costs double. */
export function nextNode(nodes, from, key) {
  const [dx, dy] = DIRS[key] || [0, 0];
  let best = null, bestCost = Infinity;
  for (const n of nodes) {
    const ahead = (n.x - from.x) * dx + (n.y - from.y) * dy;
    if (n === from || ahead <= 0) continue;
    const aside = Math.abs((n.x - from.x) * dy) + Math.abs((n.y - from.y) * dx);
    if (ahead + aside * 2 < bestCost) { best = n; bestCost = ahead + aside * 2; }
  }
  return best;
}

export function attachMapKeys(canvas, map) {
  const said = document.getElementById("mapSaid");
  canvas.addEventListener("keydown", (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const nodes = map.nodes(), at = map.current();
    if (!nodes.length) return;
    if (e.key in DIRS) {
      const to = at ? nextNode(nodes, at, e.key) : nodes.reduce((a, b) => (b.importance > a.importance ? b : a));
      if (to) {
        map.go(to);
        if (said) said.textContent = `${to.label} — ${to.path}`;
      }
    } else if (e.key === "Enter" && at) map.open(at);
    else if (e.key === "+" || e.key === "=") map.zoom(1.2);
    else if (e.key === "-") map.zoom(1 / 1.2);
    else return;
    e.preventDefault();
  });
}
