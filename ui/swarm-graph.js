(function () {
  "use strict";

  window.IgnisSwarmGraph = {
    update: () => {},
    setVisible: () => {},
    parts: {
      nodeSize: () => ({ width: 1, height: 1 }),
      layout: () => ({ height: 0, positions: new Map() }),
      graphUpTo: () => ({ edges: [], broadcasts: new Map(), asides: new Set(), active: new Set() }),
      replayDelays: () => [],
    },
  };
})();
