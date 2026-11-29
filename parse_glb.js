const fs = require("fs");
const path = "I:/Keqing/models/keqing.glb";
const buf = fs.readFileSync(path);

const magic = buf.toString("ascii", 0, 4);
const version = buf.readUInt32LE(4);
const length = buf.readUInt32LE(8);
console.log("magic:", magic, "version:", version, "fileBytes:", length);

// chunk 0 = JSON
let offset = 12;
const chunkLength = buf.readUInt32LE(offset);
const chunkType = buf.toString("ascii", offset + 4, offset + 8);
offset += 8;
const jsonStr = buf.toString("utf8", offset, offset + chunkLength);
const json = JSON.parse(jsonStr);

const anims = json.animations || [];
console.log("\n=== ANIMATIONS (" + anims.length + ") ===");
for (const a of anims) {
  let dur = 0;
  for (const s of a.samplers || []) {
    const inputAcc = (a.accessors || json.accessors || [])[s.input];
    if (inputAcc) {
      const max = (inputAcc.max || [])[0];
      const min = (inputAcc.min || [])[0];
      if (max !== undefined) dur = Math.max(dur, max - min);
    }
  }
  console.log("  - " + (a.name || "(unnamed)") + "  duration~" + dur.toFixed(2) + "s");
}

const meshes = json.meshes || [];
console.log("\n=== MESHES (" + meshes.length + ") ===");
let withMorph = 0;
let morphNames = new Set();
for (const m of meshes) {
  for (const p of m.primitives || []) {
    if (p.targets && p.targets.length > 0) {
      withMorph++;
      // 额外从 mesh.extras 或名字拿，这里只看 targets 数量
    }
  }
}
console.log("primitives with morph targets:", withMorph);

// morph target 名字一般在 mesh extras.targetNames 或 primitive extras
for (const m of meshes) {
  const names = (m.extras && m.extras.targetNames) || [];
  for (const n of names) morphNames.add(n);
}
console.log("morph target names (mesh.extras.targetNames):", Array.from(morphNames).join(", ") || "(none)");

console.log("\n=== COUNT ===");
console.log("nodes:", (json.nodes || []).length);
console.log("skins:", (json.skins || []).length);
console.log("materials:", (json.materials || []).length);
console.log("textures:", (json.textures || []).length);
console.log("images:", (json.images || []).length);
console.log("cameras:", (json.cameras || []).length);

// 场景根节点名
console.log("\n=== ROOT NODES ===");
const scenes = json.scenes || [];
for (const sc of scenes) {
  for (const nid of sc.nodes || []) {
    const n = json.nodes[nid];
    console.log("  #" + nid + " " + (n && n.name || "(unnamed)"));
  }
}
