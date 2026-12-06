const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const faces = JSON.parse(fs.readFileSync(path.join(root, 'tests/all-faces.json'), 'utf8'));
const labels = JSON.parse(fs.readFileSync(path.join(root, 'tests/labels.json'), 'utf8'));
const oldModel = JSON.parse(fs.readFileSync(path.join(root, 'data/idols/winter/classifier.json'), 'utf8'));
const dim = oldModel.dim;

function normalize(values) {
  const x = new Float64Array(values.length);
  let norm = 0;
  for (let i = 0; i < values.length; i++) norm += values[i] * values[i];
  norm = Math.sqrt(norm || 1);
  for (let i = 0; i < values.length; i++) x[i] = values[i] / norm;
  return x;
}
function sigmoid(z) {
  return 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))));
}
function probability(model, x) {
  let z = model.b;
  for (let i = 0; i < dim; i++) z += model.w[i] * x[i];
  return sigmoid(z);
}

const byImage = new Map();
for (const face of faces) {
  const label = labels[face.img];
  if (!label || face.vec.length !== dim) continue;
  if (!byImage.has(face.img)) byImage.set(face.img, { img: face.img, label, faces: [] });
  const cx = face.box[0] + face.box[2] / 2;
  const cy = face.box[1] + face.box[3] / 2;
  const inside = !!label.box && cx >= label.box[0] && cx <= label.box[0] + label.box[2] &&
    cy >= label.box[1] && cy <= label.box[1] + label.box[3];
  const dcx = label.box ? cx - (label.box[0] + label.box[2] / 2) : 0;
  const dcy = label.box ? cy - (label.box[1] + label.box[3] / 2) : 0;
  byImage.get(face.img).faces.push({ x: normalize(face.vec), y: 0, inside, centerDistance: dcx * dcx + dcy * dcy });
}

const groups = [];
const missed = [];
for (const group of byImage.values()) {
  if (group.label.pick > 0) {
    const candidates = group.faces.filter(f => f.inside).sort((a, b) => a.centerDistance - b.centerDistance);
    if (!candidates.length || !group.faces.length) {
      missed.push(group.img);
      continue;
    }
    candidates[0].y = 1;
    group.target = candidates[0];
  } else if (!group.faces.length) {
    continue;
  }
  groups.push(group);
}

function train(trainingGroups, lambda, steps = 600) {
  const samples = trainingGroups.flatMap(g => g.faces);
  const w = new Float64Array(dim);
  const mw = new Float64Array(dim);
  const vw = new Float64Array(dim);
  const gw = new Float64Array(dim);
  let b = 0, mb = 0, vb = 0;
  const beta1 = 0.9, beta2 = 0.999, eps = 1e-8;

  for (let step = 1; step <= steps; step++) {
    gw.fill(0);
    let gb = 0;
    for (const sample of samples) {
      let z = b;
      for (let j = 0; j < dim; j++) z += w[j] * sample.x[j];
      const err = sigmoid(z) - sample.y;
      gb += err;
      for (let j = 0; j < dim; j++) gw[j] += err * sample.x[j];
    }
    const invN = 1 / samples.length;
    gb *= invN;
    for (let j = 0; j < dim; j++) {
      const gradient = gw[j] * invN + lambda * w[j];
      mw[j] = beta1 * mw[j] + (1 - beta1) * gradient;
      vw[j] = beta2 * vw[j] + (1 - beta2) * gradient * gradient;
      w[j] -= 0.03 * (mw[j] / (1 - Math.pow(beta1, step))) /
        (Math.sqrt(vw[j] / (1 - Math.pow(beta2, step))) + eps);
    }
    const mh = beta1 * mb + (1 - beta1) * gb;
    const vh = beta2 * vb + (1 - beta2) * gb * gb;
    b -= 0.03 * (mh / (1 - Math.pow(beta1, step))) /
      (Math.sqrt(vh / (1 - Math.pow(beta2, step))) + eps);
    mb = mh;
    vb = vh;
  }
  return { dim, w: Array.from(w), b };
}

function recordsFor(evaluationGroups, model) {
  return evaluationGroups.map(group => ({ group, probs: group.faces.map(face => probability(model, face.x)) }));
}
function evaluate(records, threshold) {
  let positive = 0, negative = 0, top1 = 0, found = 0, rejected = 0, margins = 0;
  for (const { group, probs } of records) {
    let best = 0;
    for (let i = 1; i < probs.length; i++) if (probs[i] > probs[best]) best = i;
    if (group.label.pick > 0) {
      positive++;
      if (group.faces[best].y === 1) {
        top1++;
        if (probs[best] >= threshold) found++;
      }
      const second = probs.length > 1 ? probs.filter((_, i) => i !== best).reduce((a, b) => Math.max(a, b), 0) : 0;
      if (group.faces[best].y === 1) margins += probs[best] - second;
    } else {
      negative++;
      if (probs[best] < threshold) rejected++;
    }
  }
  return {
    positive,
    negative,
    top1,
    top1Rate: positive ? top1 / positive : 0,
    found,
    rejected,
    decisionRate: (positive + negative) ? (found + rejected) / (positive + negative) : 0,
    meanCorrectMargin: top1 ? margins / top1 : 0
  };
}
function bestThreshold(records) {
  let best = null;
  for (let threshold = 0.40; threshold <= 0.9001; threshold += 0.01) {
    const metrics = evaluate(records, threshold);
    const score = metrics.decisionRate + metrics.top1Rate * 1e-4 + metrics.meanCorrectMargin * 1e-7;
    if (!best || score > best.score + 1e-10 ||
      (Math.abs(score - best.score) < 1e-10 && Math.abs(threshold - 0.60) < Math.abs(best.threshold - 0.60))) {
      best = { threshold: Number(threshold.toFixed(2)), score, metrics };
    }
  }
  return best;
}
function compact(metrics) {
  return {
    positive: metrics.positive,
    negative: metrics.negative,
    top1: `${metrics.top1}/${metrics.positive} (${(100 * metrics.top1Rate).toFixed(1)}%)`,
    found: metrics.found,
    rejected: metrics.rejected,
    decision: `${(100 * metrics.decisionRate).toFixed(1)}%`,
    margin: Number(metrics.meanCorrectMargin.toFixed(3))
  };
}

const oldGroups = groups.filter(g => !g.img.startsWith('tests/update/'));
const newGroups = groups.filter(g => g.img.startsWith('tests/update/'));
const baselineNew = evaluate(recordsFor(newGroups, oldModel), 0.60);
console.log('DATA', JSON.stringify({ exportedFaces: faces.length, usableGroups: groups.length,
  old: oldGroups.length, heldOutNew: newGroups.length, missedPositiveMatches: missed }));
console.log('BASELINE_NEW @0.60', JSON.stringify(compact(baselineNew)));

let seed = 20261205;
function random() {
  seed |= 0; seed = seed + 0x6D2B79F5 | 0;
  let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
  t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
  return ((t ^ t >>> 14) >>> 0) / 4294967296;
}
const shuffled = oldGroups.slice();
for (let i = shuffled.length - 1; i > 0; i--) {
  const j = Math.floor(random() * (i + 1));
  [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
}

let selected = null;
for (const lambda of [0.0001, 0.001, 0.01, 0.1]) {
  const oof = [];
  for (let fold = 0; fold < 5; fold++) {
    const validation = shuffled.filter((_, i) => i % 5 === fold);
    const training = shuffled.filter((_, i) => i % 5 !== fold);
    const model = train(training, lambda);
    oof.push(...recordsFor(validation, model));
  }
  const choice = bestThreshold(oof);
  console.log('CV', JSON.stringify({ lambda, threshold: choice.threshold, ...compact(choice.metrics) }));
  if (!selected || choice.score > selected.choice.score) selected = { lambda, choice };
}

const oldOnlyModel = train(oldGroups, selected.lambda);
const heldOutRecords = recordsFor(newGroups, oldOnlyModel);
const heldOut = evaluate(heldOutRecords, selected.choice.threshold);
console.log('HELD_OUT_NEW', JSON.stringify({ lambda: selected.lambda, threshold: selected.choice.threshold,
  ...compact(heldOut) }));
for (const { group, probs } of heldOutRecords) {
  const best = probs.indexOf(Math.max(...probs));
  const target = group.faces.findIndex(f => f.y === 1);
  console.log('NEW_IMAGE', path.basename(group.img), JSON.stringify({ predictedFace: best + 1,
    actualFace: target + 1, bestProbability: Number(probs[best].toFixed(3)),
    targetProbability: target >= 0 ? Number(probs[target].toFixed(3)) : null }));
}

const finalModel = train(groups, selected.lambda);
finalModel.threshold = selected.choice.threshold;
finalModel.note = `logistic regression: ${oldGroups.length} original + ${newGroups.length} feedback images; lambda=${selected.lambda}`;
finalModel.w = finalModel.w.map(v => Number(v.toFixed(6)));
finalModel.b = Number(finalModel.b.toFixed(6));
fs.writeFileSync(path.join(root, 'tests/classifier-candidate.json'), JSON.stringify(finalModel));
console.log('CANDIDATE_SAVED tests/classifier-candidate.json');
