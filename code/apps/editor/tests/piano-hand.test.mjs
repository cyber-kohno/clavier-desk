import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { Box3, Group, Ray, SkinnedMesh, Vector3 } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { fingers, pointsForPose } from '../src/domain/motion/fingers.ts';
import { evaluate, keyDepth, keys, prepareMotion, TRAVEL } from '../src/domain/motion/motion.ts';
import { FOREARM_LENGTH, forearmEndpoints, handPointWorld, WRIST } from '../src/domain/motion/movement.ts';
import { createPianoHands } from '../src/infra/motion/piano-hand.ts';

const asset = new URL('../src/infra/motion/assets/piano-hand-right.glb', import.meta.url);
const note = (time, midiNote, finger, hand) => ({ time, duration: 0.2, midiNote, finger, hand });
const tolerance = 0.00001;
const holdTimes = new Set([1.1, 1.4, 1.65, 2.2]);
const digitNames = ['thumb', 'index', 'middle', 'ring', 'little'];

test('thumb strikes, octaves, mixed chords and thumb-under flex toward the pad on both hands', async () => {
  const bytes = await readFile(asset);
  const { scene } = await new GLTFLoader().parseAsync(
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), '',
  );
  const rigs = createPianoHands(scene);
  const joints = ['thumbcmcR', 'thumbproximalR', 'thumbdistalR'];
  const bindBones = joints.map(name => rigs.right.root.getObjectByName(name));
  const point = object => object.getWorldPosition(new Vector3());
  const bindChain = [...bindBones, rigs.right.contacts[1]].map(point);
  const bindFacing = bindChain[3].clone().sub(new Box3().setFromObject(scene.getObjectByName('NailthumbR'), true).getCenter(new Vector3()));
  const localPadDirections = bindBones.map((bone, i) => {
    const axis = bindChain[i + 1].clone().sub(bindChain[i]).normalize();
    const facing = bindFacing.clone().addScaledVector(axis, -bindFacing.dot(axis)).normalize();
    return bone.worldToLocal(facing.add(bindChain[i]));
  });
  const length = bindChain.slice(1).map((joint, i) => joint.distanceTo(bindChain[i]));
  const pivot = new Vector3(...WRIST);
  const crossingClearanceTimes = new Set([0.88, 0.92, 0.96, 0.99, 1.02, 1.05, 1.08, 1.12, 1.16, 1.19, 1.23, 1.28]);
  const fingerClearanceTimes = new Set([0.965, 0.97, 0.975, 0.98, 0.985, 1.255, 1.26, 1.265, 1.27, 1.275, 1.28]);
  for (const side of ['right', 'left']) {
    const rig = rigs[side], hand = new Group();
    hand.add(rig.root);
    const bones = joints.map(name => rig.root.getObjectByName(name));
    const checkFingerClearance = thumbClearanceCheck(rig.root.getObjectByName('SkinR'));
    const event = (time, midi, finger) => note(time, side === 'right' ? midi : 112 - midi, finger, side);
    const passages = [
      { events: [event(1, 60, 1)], times: [0.96, 1.02, 1.1, 1.23, 1.28], crossing: false },
      ...[61, 66, 70].map(midi => ({
        events: [event(1, midi, 1)], times: [0.92, 0.96, 0.99, 1.02, 1.1, 1.23, 1.28, 1.33], crossing: false,
      })),
      { events: [event(1, 60, 1), event(1, 72, 5)], times: [1.02, 1.1, 1.23], crossing: false },
      ...[61, 66, 70].map(midi => ({
        events: [event(1, midi, 1), event(1, midi + 12, 5)],
        times: [0.98, 1, 1.02, 1.1, 1.23, 1.27, 1.30], crossing: false,
      })),
      ...[[61, 65, 73], [68, 72, 80]].map(pitches => ({
        events: pitches.map((midi, i) => event(1, midi, [1, 3, 5][i])),
        times: [0.98, 1.02, 1.1, 1.23, 1.28], crossing: false,
      })),
      { events: [60, 62, 64, 65, 67].map((midi, i) => event(0.4 + 0.2 * i, midi, [1, 2, 3, 1, 2][i])),
        times: Array.from({ length: 81 }, (_, i) => (176 + i) / 200), crossing: true },
      ...[0.15, 0.25].map(period => {
        const start = 0.4 + 3 * period - 0.12;
        const end = 0.4 + 4 * period + 0.10;
        return {
          events: [60, 62, 64, 65, 67].map((midi, i) => ({
            ...event(0.4 + period * i, midi, [1, 2, 3, 1, 2][i]), duration: period,
          })),
          times: Array.from({ length: Math.round((end - start) * 100) + 1 },
            (_, i) => (Math.round(start * 100) + i) / 100),
          crossing: true,
          checkAllSamples: true,
        };
      }),
    ];
    for (const { events, times, crossing, checkAllSamples } of passages) {
      const { notes } = prepareMotion(events);
      let previousPadFacing;
      for (const time of times) {
        const frame = evaluate(notes, time, 'scale', 'connected', 'smooth', true)[side];
        hand.rotation.set(...frame.rotation);
        hand.position.fromArray(frame.position).add(pivot).sub(pivot.clone().applyQuaternion(hand.quaternion));
        const { elbow, wrist } = forearmEndpoints(frame.position, side, frame.forearmGuide);
        rig.pose(frame, new Vector3(...elbow).sub(new Vector3(...wrist)), hand.quaternion);
        hand.updateMatrixWorld(true);
        const chain = [...bones, rig.contacts[1]].map(point);
        const links = chain.slice(1).map((joint, i) => joint.clone().sub(chain[i]));
        for (const [i, link] of links.entries()) {
          assert.ok(Math.abs(link.length() - length[i]) < tolerance, `${side} thumb length at ${time}s, link ${i}`);
          link.normalize();
        }
        for (const i of [0, 1]) {
          const inward = bones[i].localToWorld(localPadDirections[i].clone()).sub(chain[i]).normalize();
          assert.ok(links[i + 1].dot(inward) > 0.015, `${side} thumb bends away from its pad at ${time}s, hinge ${i}`);
          assert.ok(Math.abs(links[i + 1].dot(new Vector3().crossVectors(links[i], inward))) < tolerance);
        }
        if (crossing) {
          assert.ok(frame.joints[1].opposition > 0);
          const facing = bones[2].localToWorld(localPadDirections[2].clone()).sub(chain[2]).normalize();
          if (previousPadFacing) {
            const limit = checkAllSamples ? 36 : 18;
            assert.ok(previousPadFacing.angleTo(facing) < limit * Math.PI / 180, `${side} thumb rolls abruptly at ${time}s`);
          }
          previousPadFacing = facing;
          if (checkAllSamples || fingerClearanceTimes.has(time)) {
            assert.ok(checkFingerClearance(), `${side} thumb clips an adjacent finger at ${time}s`);
          }
        }
        const active = frame.activeNotes.findIndex(active => active.finger === 1);
        if (active >= 0 && keyDepth(frame, frame.activeNotes[active].midiNote) > 0) {
          const [, y] = frame.targets[active];
          const midi = frame.activeNotes[active].midiNote;
          assert.ok(Math.abs(chain[3].y - (y - keyDepth(frame, midi) * TRAVEL)) < tolerance);
          const key = keys.find(key => key.midiNote === midi);
          assert.ok(Math.abs(chain[3].x - key.target[0]) < key.width / 2);
          assert.ok(Math.abs(chain[3].z - key.z) < key.length / 2);
        }
        if (!crossing || checkAllSamples || crossingClearanceTimes.has(time)) assertSkinClearsKeys(rig.root, keys, frame, time);
      }
    }
  }
  rigs.dispose();
});

test('ring-to-thumb crossings preserve pressed contacts and retract clear of the next index finger', async () => {
  const bytes = await readFile(asset);
  const { scene } = await new GLTFLoader().parseAsync(
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), '',
  );
  const rigs = createPianoHands(scene);
  const pivot = new Vector3(...WRIST);
  const point = object => object.getWorldPosition(new Vector3());
  for (const side of ['right', 'left']) {
    const rig = rigs[side], hand = new Group();
    const checkFingerClearance = thumbClearanceCheck(rig.root.getObjectByName('SkinR'));
    const chain = ['thumbcmcR', 'thumbproximalR', 'thumbdistalR'].map(name => rig.root.getObjectByName(name));
    chain.push(rig.contacts[1]);
    const lengths = () => chain.slice(1).map((joint, i) => point(joint).distanceTo(point(chain[i])));
    const bind = lengths();
    hand.add(rig.root);
    const pitches = [60, 62, 64, 65, 67, 69].map(midi => side === 'right' ? midi : 112 - midi);
    const checkedKeys = keys.filter(key =>
      key.midiNote >= Math.min(...pitches) - 6 && key.midiNote <= Math.max(...pitches) + 6);
    for (const period of [0.15, 0.20, 0.25]) {
      const onset = 0.4 + 4 * period;
      const { notes } = prepareMotion(pitches.map((midi, i) => ({
        ...note(0.4 + i * period, midi, [1, 2, 3, 4, 1, 2][i], side), duration: period,
      })));
      const before = Math.round((onset - 0.12) * 400);
      const after = Math.round((onset + period + 0.20) * 400);
      const landing = Math.round(onset * 400);
      for (let sample = before; sample <= after; sample += sample >= landing - 20 && sample < landing + 20 ? 1 : 2) {
        const time = sample / 400;
        const frame = evaluate(notes, time, 'scale', 'connected', 'smooth', true)[side];
        hand.rotation.set(...frame.rotation);
        hand.position.fromArray(frame.position).add(pivot).sub(pivot.clone().applyQuaternion(hand.quaternion));
        const { elbow, wrist } = forearmEndpoints(frame.position, side, frame.forearmGuide);
        rig.pose(frame, new Vector3(...elbow).sub(new Vector3(...wrist)), hand.quaternion);
        hand.updateMatrixWorld(true);
        assert.ok(checkFingerClearance(), `${side} ${period}s ring crossing clips a finger at ${time}s`);
        assertSkinClearsKeys(rig.root, checkedKeys, frame, time);
        for (const event of frame.activeNotes) {
          const depth = keyDepth(frame, event.midiNote);
          if (depth <= 0) continue;
          const key = keys.find(key => key.midiNote === event.midiNote);
          const contact = point(rig.contacts[event.finger]);
          assert.ok(Math.abs(contact.y - (key.target[1] - depth * TRAVEL)) < tolerance);
          assert.ok(Math.abs(contact.x - key.target[0]) < key.width / 2);
          assert.ok(Math.abs(contact.z - key.z) < key.length / 2);
          if (event.finger === 1) {
            lengths().forEach((length, i) => assert.ok(Math.abs(length - bind[i]) < tolerance));
          }
        }
      }
    }
  }
  rigs.dispose();
});

test('held mixed octaves preserve key contacts as individual fingers enter and leave', async () => {
  const bytes = await readFile(asset);
  const { scene } = await new GLTFLoader().parseAsync(
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), '',
  );
  const rigs = createPianoHands(scene);
  const pivot = new Vector3(...WRIST);
  const timings = [
    [[1, 0.32], [1.04, 0.37], [1.08, 0.26]],
    [[1.04, 0.33], [1, 0.30], [1.08, 0.34]],
  ];
  for (const side of ['right', 'left']) {
    const rig = rigs[side], hand = new Group();
    hand.add(rig.root);
    const chain = ['thumbcmcR', 'thumbproximalR', 'thumbdistalR'].map(name => rig.root.getObjectByName(name));
    chain.push(rig.contacts[1]);
    const lengths = () => {
      const points = chain.map(joint => joint.getWorldPosition(new Vector3()));
      return points.slice(1).map((point, i) => point.distanceTo(points[i]));
    };
    const bind = lengths();
    for (const timing of timings) {
      const events = timing.map(([time, duration], i) => {
        const midi = [61, 65, 73][i];
        return { ...note(time, side === 'right' ? midi : 112 - midi, [1, 3, 5][i], side), duration };
      });
      const { notes } = prepareMotion(events);
      const pressedCounts = new Set();
      for (const time of [0.99, 1.02, 1.06, 1.11, 1.25, 1.32, 1.36, 1.40, 1.43, 1.47]) {
        const frame = evaluate(notes, time, 'scale', 'connected', 'smooth', true)[side];
        hand.rotation.set(...frame.rotation);
        hand.position.fromArray(frame.position).add(pivot).sub(pivot.clone().applyQuaternion(hand.quaternion));
        const { elbow, wrist } = forearmEndpoints(frame.position, side, frame.forearmGuide);
        rig.pose(frame, new Vector3(...elbow).sub(new Vector3(...wrist)), hand.quaternion);
        hand.updateMatrixWorld(true);
        const pressed = frame.activeNotes.filter(event => keyDepth(frame, event.midiNote) > 0);
        pressedCounts.add(pressed.length);
        for (const event of pressed) {
          const key = keys.find(key => key.midiNote === event.midiNote);
          const depth = keyDepth(frame, event.midiNote);
          const contact = rig.contacts[event.finger].getWorldPosition(new Vector3());
          assert.ok(Math.abs(contact.y - (key.target[1] - depth * TRAVEL)) < tolerance);
          assert.ok(Math.abs(contact.x - key.target[0]) < key.width / 2);
          assert.ok(Math.abs(contact.z - key.z) < key.length / 2);
        }
        if (pressed.some(event => event.finger === 1)) {
          lengths().forEach((length, i) => assert.ok(Math.abs(length - bind[i]) < tolerance));
        }
        assertSkinClearsKeys(rig.root, keys, frame, time);
      }
      for (const count of [1, 2, 3]) assert.ok(pressedCounts.has(count));
    }
  }
  rigs.dispose();
});

function thumbClearanceCheck(skin) {
  return fingerClearanceCheck(skin, 'thumb', ['index', 'middle', 'ring']);
}

function fingerClearanceCheck(skin, first, neighborsToCheck) {
  const { index, attributes: { skinIndex, skinWeight } } = skin.geometry;
  const names = skin.skeleton.bones.map(bone => bone.name.match(/^(thumb(?!cmc)|index|middle|ring|little)/)?.[1]);
  const checked = new Set([first, ...neighborsToCheck]);
  const bounds = new Box3(), ray = new Ray(), intersection = new Vector3();
  const vertices = Array.from({ length: skinIndex.count }, (_, i) => {
    const weights = { thumb: 0, index: 0, middle: 0, ring: 0, little: 0 };
    for (let j = 0; j < 4; j++) {
      const name = names[skinIndex.getComponent(i, j)];
      if (name) weights[name] += skinWeight.getComponent(i, j);
    }
    return { i, point: new Vector3(), digit: Object.keys(weights).find(name => weights[name] >= 0.55) };
  });
  const primary = [], neighbors = [], sampled = new Set();
  for (let i = 0; i < index.count; i += 3) {
    const corners = [0, 1, 2].map(k => vertices[index.getX(i + k)]);
    const { digit } = corners[0];
    if (!checked.has(digit) || corners.some(vertex => vertex.digit !== digit)) continue;
    corners.forEach(vertex => sampled.add(vertex));
    (digit === first ? primary : neighbors).push({ points: corners.map(vertex => vertex.point), box: new Box3() });
  }
  function crosses(a, b) {
    for (let i = 0; i < 3; i++) {
      ray.origin.copy(a[i]);
      ray.direction.copy(a[(i + 1) % 3]).sub(a[i]);
      const length = ray.direction.length();
      if (length < 1e-10) continue;
      ray.direction.divideScalar(length);
      if (ray.intersectTriangle(...b, false, intersection) &&
          intersection.distanceToSquared(ray.origin) < length * length - 1e-12) return true;
    }
    return false;
  }
  return () => {
    for (const { i, point } of sampled) skin.localToWorld(skin.getVertexPosition(i, point));
    bounds.makeEmpty();
    for (const triangle of primary) bounds.union(triangle.box.setFromPoints(triangle.points));
    return neighbors.every(other => !other.box.setFromPoints(other.points).intersectsBox(bounds) ||
      primary.every(triangle => !triangle.box.intersectsBox(other.box) ||
        (!crosses(triangle.points, other.points) && !crosses(other.points, triangle.points))));
  };
}

test('both resting hands taper at the palm and keep a shallow arc across the webs', async () => {
  const bytes = await readFile(asset);
  const { scene } = await new GLTFLoader().parseAsync(
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), '',
  );
  const rigs = createPianoHands(scene);
  const frame = evaluate([], 0);
  for (const side of ['right', 'left']) {
    const rig = rigs[side];
    const skin = rig.root.getObjectByName('SkinR');
    const wrist = rig.root.getObjectByName('handR');
    const palmShape = skin.morphTargetDictionary['Relax.palm'];
    assert.ok(Number.isInteger(skin.morphTargetDictionary['Flex.little']));
    assert.ok(Number.isInteger(skin.morphTargetDictionary['Press.thumb']));
    assert.ok(Number.isInteger(skin.morphTargetDictionary['Spread.outer']));
    const { elbow, wrist: guide } = forearmEndpoints(frame[side].position, side);
    rig.pose(frame[side], new Vector3(...elbow).sub(new Vector3(...guide)), new Group().quaternion);
    rig.root.updateMatrixWorld(true);
    assert.equal(skin.morphTargetInfluences[palmShape], 1);
    const origin = wrist.getWorldPosition(new Vector3());
    const sign = side === 'right' ? 1 : -1;
    const point = new Vector3();
    const profile = () => {
      let outerPalm = -Infinity, wristEdge = -Infinity;
      for (let index = 0; index < skin.geometry.attributes.position.count; index++) {
        skin.localToWorld(skin.getVertexPosition(index, point)).sub(origin);
        if (point.z < -0.031 && point.z > -0.048) outerPalm = Math.max(outerPalm, sign * point.x);
        if (Math.abs(point.z) < 0.008) wristEdge = Math.max(wristEdge, sign * point.x);
      }
      return { outerPalm, wristEdge };
    };
    const relaxed = profile();
    const adjustedWebs = projectedWebs(skin, origin, sign);
    skin.morphTargetInfluences[palmShape] = 0;
    const original = profile();
    const authoredWebs = projectedWebs(skin, origin, sign);
    assert.ok(original.outerPalm - relaxed.outerPalm > 0.004);
    assert.ok(Math.abs(original.wristEdge - relaxed.wristEdge) < tolerance);
    assert.ok(Math.abs(adjustedWebs[0] - authoredWebs[0]) < tolerance);
    assert.ok(adjustedWebs[1] < authoredWebs[1] - 0.004);
    assert.ok(adjustedWebs[2] < authoredWebs[2] - 0.003);
    assert.ok(Math.max(...adjustedWebs) - Math.min(...adjustedWebs) < 0.0045);
  }
  rigs.dispose();
});

function projectedWebs(skin, wrist, sign) {
  const point = new Vector3();
  const vertices = Array.from({ length: skin.geometry.attributes.position.count }, (_, i) => {
    skin.localToWorld(skin.getVertexPosition(i, point)).sub(wrist);
    return [sign * point.x, -point.z];
  });
  // Find the base of each visible gap in the top-view triangle silhouette.
  const ranges = [[-14, -8], [7, 14], [29, 36]];
  const columns = new Float64Array(51);
  const { index } = skin.geometry;
  for (let i = 0; i < index.count; i += 3) {
    for (let j = 0; j < 3; j++) {
      const [ax, az] = vertices[index.getX(i + j)];
      const [bx, bz] = vertices[index.getX(i + (j + 1) % 3)];
      if (ax === bx) continue;
      const low = Math.max(-14, Math.ceil(Math.min(ax, bx) * 1000));
      const high = Math.min(36, Math.floor(Math.max(ax, bx) * 1000));
      for (let x = low; x <= high; x++) {
        const z = az + (bz - az) * (x / 1000 - ax) / (bx - ax);
        columns[x + 14] = Math.max(columns[x + 14], z);
      }
    }
  }
  return ranges.map(([start, end]) => Math.min(...columns.slice(start + 14, end + 15)));
}

test('both rigs share one model while following their own contacts and elbow guides', async () => {
  const bytes = await readFile(asset);
  const { scene } = await new GLTFLoader().parseAsync(
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), '',
  );
  const rigs = createPianoHands(scene);
  const leftSkin = rigs.left.root.getObjectByProperty('type', 'SkinnedMesh');
  const rightSkin = rigs.right.root.getObjectByProperty('type', 'SkinnedMesh');
  assert.equal(leftSkin.geometry, rightSkin.geometry);
  assert.equal(leftSkin.material, rightSkin.material);
  assert.notEqual(leftSkin.skeleton.bones[0], rightSkin.skeleton.bones[0]);

  // Reflect the passage around D in a lower octave. Its black/white pattern is symmetric.
  const rightNotes = [
    note(1, 60, 1, 'right'), note(1.3, 64, 3, 'right'), note(1.55, 66, 3, 'right'),
    note(2.1, 62, 1, 'right'), note(2.1, 66, 2, 'right'), note(2.1, 69, 5, 'right'),
  ];
  const { notes } = prepareMotion([...rightNotes, ...rightNotes.map(event => ({
    ...event, hand: 'left', midiNote: 112 - event.midiNote,
  }))]);
  const hands = { left: new Group(), right: new Group() };
  for (const side of ['left', 'right']) verifyHand(rigs[side], hands[side], notes, side);
  verifyBlackThumbChord(rigs, hands);
  rigs.dispose();
  assert.equal(hands.left.children.length, 0);
  assert.equal(hands.right.children.length, 0);
});

function verifyBlackThumbChord(rigs, hands) {
  // Measure 100 of the reported score, plus the same fingering reflected for the left hand.
  const rightNotes = [note(1, 54, 1, 'right'), note(1, 57, 2, 'right'), note(1, 62, 5, 'right')]
    .map(event => ({ ...event, duration: 2.25 }));
  const { notes } = prepareMotion([...rightNotes, ...rightNotes.map(event => ({
    ...event, hand: 'left', midiNote: 112 - event.midiNote,
  }))]);
  const blackKeys = keys.filter(key => key.black);
  const blackFront = blackKeys[0].z + blackKeys[0].length / 2;
  const wrist = new Vector3(...WRIST);
  for (const side of ['right', 'left']) {
    const hand = hands[side], rig = rigs[side];
    for (const time of [0.97, 1, 1.025, 1.05, 1.1, 1.5, 3.24, 3.28, 3.32]) {
      const frame = evaluate(notes, time, 'scale', 'connected', 'smooth', true)[side];
      hand.rotation.set(...frame.rotation);
      hand.position.fromArray(frame.position).add(wrist).sub(wrist.clone().applyQuaternion(hand.quaternion));
      const { wrist: guideWrist, elbow } = forearmEndpoints(frame.position, side, frame.forearmGuide);
      rig.pose(frame, new Vector3(...elbow).sub(new Vector3(...guideWrist)), hand.quaternion);
      hand.updateMatrixWorld(true);
      if (time >= 1 && time < 3.25) {
        for (const [index, active] of frame.activeNotes.entries()) {
          const contact = rig.contacts[active.finger].getWorldPosition(new Vector3());
          const [x, y, z] = frame.targets[index];
          const surface = y - (frame.depths?.[index] ?? frame.depth) * TRAVEL;
          assert.ok(Math.hypot(contact.x - x, contact.y - surface) < tolerance);
          if (active.finger === 1) assert.ok(Math.abs(contact.z - z) < tolerance);
          else assert.ok(contact.z < blackFront - 0.002, `${side} finger ${active.finger} did not enter the gap`);
          if (active.finger !== 1 && time === 1.1) {
            assert.ok(proximalPitch(rig.root, active.finger) < Math.PI / 6);
          }
        }
      }
      assertSkinClearsKeys(rig.root, blackKeys, frame, time);
    }
  }
}

function assertSkinClearsKeys(scene, checkedKeys, frame, time, pressedTolerance = 0.0025) {
  const world = new Vector3();
  const surfaceBoxes = checkedKeys.map(key => {
    const depth = keyDepth(frame, key.midiNote);
    return { key, top: key.target[1] - depth * TRAVEL, allowance: depth > 0 ? pressedTolerance : 0.0025 };
  });
  const highest = Math.max(...surfaceBoxes.map(({ top, allowance }) => top - allowance));
  scene.traverse(object => {
    if (!(object instanceof SkinnedMesh) || object.userData.name !== 'Skin.R') return;
    for (let index = 0; index < object.geometry.attributes.position.count; index++) {
      object.localToWorld(object.getVertexPosition(index, world));
      if (world.y >= highest) continue;
      assert.ok(surfaceBoxes.every(({ key, top, allowance }) =>
        Math.abs(world.x - key.target[0]) >= key.width / 2 ||
        Math.abs(world.z - key.z) >= key.length / 2 ||
        world.y < top - key.height ||
        world.y >= top - allowance),
      `skin penetrated a key at ${time} s vertex ${index} point ${world.toArray()} bind ${object.geometry.attributes.position.getX(index)} / ${object.geometry.attributes.position.getZ(index)}`);
    }
  });
}

function verifyHand(rig, hand, notes, side) {
  const scene = rig.root;
  const inward = side === 'right' ? 1 : -1;
  const forearmBone = scene.getObjectByProperty('name', 'forearmR');
  const wristBone = scene.getObjectByProperty('name', 'handR');
  const bindWrist = wristBone.getWorldPosition(new Vector3());
  const thumbBase = scene.getObjectByProperty('name', 'thumbcmcR').getWorldPosition(new Vector3());
  const thumbTip = rig.contacts[1].getWorldPosition(new Vector3());
  assert.ok(thumbBase.distanceTo(thumbTip) < 0.066, 'the thumb should have a compact bind pose');
  hand.add(scene);
  const wristPivot = new Vector3(...WRIST);

  const world = new Vector3();
  for (const time of [0, 0.93, 1, 1.1, 1.27, 1.34, 1.4, 1.55, 1.65, 2.1, 2.2, 2.3, 2.7, 1.1]) {
    const frame = evaluate(notes, time, 'scale', 'connected', 'smooth', true)[side];
    hand.rotation.set(...frame.rotation);
    hand.position.fromArray(frame.position).add(wristPivot)
      .sub(wristPivot.clone().applyQuaternion(hand.quaternion));
    const { wrist, elbow } = forearmEndpoints(frame.position, side, frame.forearmGuide);
    rig.pose(frame, new Vector3(...elbow).sub(new Vector3(...wrist)), hand.quaternion);
    hand.updateMatrixWorld(true);
    const shownForearm = forearmBone.getWorldPosition(new Vector3()).sub(wristBone.getWorldPosition(new Vector3()));
    const expectedForearm = new Vector3(...elbow).sub(new Vector3(...wrist));
    assert.ok(Math.abs(shownForearm.length() - FOREARM_LENGTH) < tolerance);
    assert.ok(shownForearm.distanceTo(expectedForearm) < tolerance);

    for (const finger of fingers) {
      const tip = pointsForPose(side, finger, frame.joints[finger])[2];
      const expected = handPointWorld(frame.position, frame.rotation, tip);
      const isActive = frame.activeNotes.some(note => note.finger === finger);
      if (!isActive) {
        // Free fingers travel with the wrist when another finger reaches.
        const shift = wristBone.getWorldPosition(new Vector3()).sub(hand.localToWorld(bindWrist.clone()));
        expected[0] += shift.x;
        expected[2] += shift.z;
      }
      rig.contacts[finger].getWorldPosition(world);
      if (finger === 1) {
        assert.ok(inward * (world.x - expected[0]) >= -tolerance, `thumb spread at ${time}`);
        if (time === 0) assert.ok(inward * (world.x - expected[0]) > 0.006, 'idle thumb should sit closer to the palm');
      } else {
        if (isActive) assert.ok(Math.abs(world.x - expected[0]) < tolerance, `finger ${finger} at ${time}`);
        if (!isActive) {
          // The rendered rest pose can splay to keep unplayed fingers in order.
          for (const neighbor of [finger - 1, finger + 1].filter(value => value >= 2 && value <= 5)) {
            const neighborX = rig.contacts[neighbor].getWorldPosition(new Vector3()).x;
            assert.ok(inward * Math.sign(neighbor - finger) * (neighborX - world.x) >= -tolerance,
              `${side} idle finger ${finger} crossed ${neighbor} at ${time}s`);
          }
          assert.ok(world.z > expected[2] + 0.005, `${side} idle finger ${finger} remained extended at ${time}s`);
          assert.ok(fingerBend(scene, finger) >= 33.9 * Math.PI / 180,
            `${side} idle finger ${finger} is too straight at ${time}s`);
          if (time === 0 || holdTimes.has(time)) {
            const knuckle = scene.getObjectByName(`${digitNames[finger - 1]}proximalR`).getWorldPosition(new Vector3());
            const middle = scene.getObjectByName(`${digitNames[finger - 1]}middleR`).getWorldPosition(new Vector3());
            assert.ok(knuckle.y > wristBone.getWorldPosition(new Vector3()).y + 0.008,
              `${side} idle knuckle ${finger} should rise above the wrist`);
            assert.ok(knuckle.y + 0.005 > middle.y, `${side} idle middle joint ${finger} curls upward at ${time}s (${middle.y-knuckle.y} m)`);
            assert.ok(world.y < knuckle.y, `${side} idle finger ${finger} points up`);
          }
        }
      }
      assert.ok(world.z >= expected[2] - tolerance, `finger ${finger} moved toward the black keys at ${time}`);
      if (frame.activeNotes.some(note => note.finger === finger)) {
        assert.ok(world.y >= expected[1] - tolerance, `finger ${finger} dropped below its planned height at ${time}`);
      }
    }
    let hasSkin = false;
    scene.traverse(object => {
      if (!(object instanceof SkinnedMesh)) return;
      hasSkin = true;
      for (const bone of object.skeleton.bones) assert.ok(bone.matrixWorld.elements.every(Number.isFinite));
    });
    assert.ok(hasSkin);
    for (const [index, active] of frame.activeNotes.entries()) {
      if (time < active.time || time >= active.time + active.duration) continue;
      const surface = new Vector3(...frame.targets[index]);
      surface.y -= (frame.depths?.[index] ?? frame.depth) * TRAVEL;
      rig.contacts[active.finger].getWorldPosition(world);
      const key = keys.find(key => key.midiNote === active.midiNote);
      assert.ok(Math.hypot(world.x - surface.x, world.y - surface.y) < tolerance,
        `MIDI ${active.midiNote} at ${time}`);
      if (key.black) assert.ok(Math.abs(world.z - surface.z) < tolerance);
      else assert.ok(Math.abs(world.z - key.z) < key.length / 2);
      if (active.finger !== 1) {
        assert.ok(fingerBend(scene, active.finger) >= 23.9 * Math.PI / 180,
          `${side} finger ${active.finger} is too straight at ${time}s`);
      }
    }
    if (holdTimes.has(time)) assertSkinClearsKeys(scene, keys, frame, time);
  }
}

function fingerBend(scene, finger) {
  const digit = digitNames[finger - 1];
  const [base, pip, dip] = ['proximal', 'middle', 'distal'].map(part =>
    scene.getObjectByName(`${digit}${part}R`).getWorldPosition(new Vector3()));
  const axis = dip.clone().sub(base);
  const span = axis.length();
  axis.divideScalar(span);
  const up = new Vector3(0, 1, 0).addScaledVector(axis, -axis.y).normalize();
  const joint = pip.sub(base);
  const height = joint.dot(up);
  const along = joint.dot(axis);
  return Math.atan2(height, along) + Math.atan2(height, span - along);
}

function proximalPitch(scene, finger) {
  const digit = digitNames[finger - 1];
  const base = scene.getObjectByName(`${digit}proximalR`).getWorldPosition(new Vector3());
  const middle = scene.getObjectByName(`${digit}middleR`).getWorldPosition(new Vector3());
  return Math.asin(middle.sub(base).normalize().y * -1);
}

test('free fingers flex during the white-key chords in measure 3', async () => {
  const bytes = await readFile(asset);
  const { scene } = await new GLTFLoader().parseAsync(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), '');
  const rigs = createPianoHands(scene);
  const pivot = new Vector3(...WRIST);
  const point = object => object.getWorldPosition(new Vector3());
  for (const side of ['right', 'left']) {
    const rig = rigs[side], hand = new Group();
    hand.add(rig.root);
    const pitch = midi => side === 'right' ? midi : 112 - midi;
    const { notes } = prepareMotion([
      ...[[60, 1], [65, 3], [69, 5]].map(([midi, finger]) => ({ ...note(1, pitch(midi), finger, side), duration: 0.6 })),
      ...[[62, 2], [67, 4]].map(([midi, finger]) => ({ ...note(1.6, pitch(midi), finger, side), duration: 0.6 })),
    ]);
    const skin = rig.root.getObjectByName('SkinR');
    const adjacentPairs = [['index', 'middle'], ['middle', 'ring'], ['ring', 'little']]
      .map(([first, second]) => [first, second, fingerClearanceCheck(skin, first, [second])]);
    const pose = frame => {
      hand.rotation.set(...frame.rotation);
      hand.position.fromArray(frame.position).add(pivot).sub(pivot.clone().applyQuaternion(hand.quaternion));
      const { elbow, wrist } = forearmEndpoints(frame.position, side, frame.forearmGuide);
      rig.pose(frame, new Vector3(...elbow).sub(new Vector3(...wrist)), hand.quaternion);
      hand.updateMatrixWorld(true);
    };
    const checked = keys.filter(key => key.midiNote >= Math.min(pitch(54), pitch(74)) &&
      key.midiNote <= Math.max(pitch(54), pitch(74)));
    for (const [strike, free] of [[1, [2, 4]], [1.6, [3, 5]]]) {
      for (const time of [strike + 0.01, strike + 0.03, strike + 0.12, strike + 0.27]) {
        const frame = evaluate(notes, time, 'scale', 'connected', 'smooth', true)[side];
        pose(frame);
        assertSkinClearsKeys(rig.root, checked, frame, time);
        for (const active of frame.activeNotes) {
          const depth = keyDepth(frame, active.midiNote);
          if (!depth) continue;
          const key = keys.find(key => key.midiNote === active.midiNote);
          const contact = point(rig.contacts[active.finger]);
          assert.ok(Math.abs(contact.y - (key.target[1] - depth * TRAVEL)) < tolerance);
          assert.ok(Math.abs(contact.x - key.target[0]) < key.width / 2);
          assert.ok(Math.abs(contact.z - key.z) < key.length / 2);
        }
      }
      const frame = evaluate(notes, strike + 0.12, 'scale', 'connected', 'smooth', true)[side];
      assert.ok(free.every(finger => frame.activeNotes.every(active => active.finger !== finger)));
      pose(frame);
      const followed = free.map(finger => point(rig.contacts[finger]));
      const followedBend = free.map(finger => fingerBend(rig.root, finger));
      if (strike === 1) {
        const middle = point(rig.contacts[3]), ring = point(rig.contacts[4]);
        assert.ok(Math.abs(ring.x - middle.x) > 0.020, `${side} free ring finger crowds the middle finger`);
      }
      // Hold the wrist and planned key surfaces fixed while removing the
      // pressure that contributes the extra motion of the free fingers.
      pose({ ...frame, depth: 0, depths: frame.activeNotes.map(() => 0),
        targets: frame.targets.map(([x, y, z], i) => [x, y - (frame.depths?.[i] ?? frame.depth) * TRAVEL, z]) });
      for (const [index, finger] of free.entries()) {
        const staticPad = point(rig.contacts[finger]);
        assert.ok(followed[index].z > staticPad.z + 0.007 && followed[index].z < staticPad.z + 0.024,
          `${side} finger ${finger} at ${strike}: pad moved ${followed[index].z-staticPad.z}, technique ${frame.technique}`);
        assert.ok(followedBend[index] > fingerBend(rig.root, finger) + 5 * Math.PI / 180,
          `${side} finger ${finger} at ${strike} should visibly flex`);
      }
    }
    for (let sample = 90; sample <= 230; sample++) {
      const time = sample / 100;
      pose(evaluate(notes, time, 'scale', 'connected', 'smooth', true)[side]);
      for (const [first, second, clears] of adjacentPairs) {
        assert.ok(clears(), `${side} ${first} and ${second} intersect at ${time}s`);
      }
    }
  }
  rigs.dispose();
});

test('the E-flat and G dyad from measure 4 keeps both fingers on their own keys', async () => {
  const bytes = await readFile(asset);
  const { scene } = await new GLTFLoader().parseAsync(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), '');
  const rigs = createPianoHands(scene);
  const pivot = new Vector3(...WRIST);
  // Measure 4 at quarter note = 120, with the tied dyad sustained for 0.75 s.
  const passage = [[3.5, 62, 1, 1], [5.25, 63, 2, 0.75], [5.25, 67, 4, 0.75],
    [6.5, 63, 2, 1], [6.5, 67, 4, 1]];
  for (const side of ['right', 'left']) {
    const rig = rigs[side], hand = new Group();
    hand.add(rig.root);
    const pitch = midi => side === 'right' ? midi : 112 - midi;
    const { notes } = prepareMotion(passage.map(([time, midi, finger, duration]) => ({
      ...note(time, pitch(midi), finger, side), duration,
    })));
    const checked = keys.filter(key => Math.abs(key.midiNote - pitch(65)) <= 8);
    const point = object => object.getWorldPosition(new Vector3());
    const chains = [2, 4].map(finger => ['proximal', 'middle', 'distal']
      .map(part => rig.root.getObjectByName(digitNames[finger - 1] + part + 'R')).concat(rig.contacts[finger]));
    const links = chain => chain.slice(1).map((joint, i) => point(joint).sub(point(chain[i])));
    const bind = chains.map(chain => links(chain).map(link => link.length()));
    const times = [...Array.from({ length: 29 }, (_, i) => (1030 + i) / 200), 5.5, 5.95,
      ...Array.from({ length: 21 }, (_, i) => (1199 + i) / 200), 6.55, 6.65];
    for (const time of times) {
      const frame = evaluate(notes, time, 'scale', 'connected', 'smooth', true)[side];
      hand.rotation.set(...frame.rotation);
      hand.position.fromArray(frame.position).add(pivot).sub(pivot.clone().applyQuaternion(hand.quaternion));
      const { elbow, wrist } = forearmEndpoints(frame.position, side, frame.forearmGuide);
      rig.pose(frame, new Vector3(...elbow).sub(new Vector3(...wrist)), hand.quaternion);
      hand.updateMatrixWorld(true);
      assertSkinClearsKeys(rig.root, checked, frame, time);
      for (const active of frame.activeNotes) {
        const drop = keyDepth(frame, active.midiNote);
        if (drop <= 0) continue;
        const key = keys.find(key => key.midiNote === active.midiNote);
        const contact = point(rig.contacts[active.finger]);
        assert.ok(Math.abs(contact.y - (key.target[1] - drop * TRAVEL)) < tolerance);
        assert.ok(Math.abs(contact.x - key.target[0]) < key.width / 2);
        assert.ok(Math.abs(contact.z - key.z) < key.length / 2);
      }
      const ringDepth = keyDepth(frame, pitch(67));
      if (ringDepth > 0) {
        const ring = links(chains[1]);
        assert.ok(proximalPitch(rig.root, 4) < 15 * Math.PI / 180,
          `${side} ring proximal link dips during the stroke at ${time}s`);
        assert.ok(-ring[0].y < 0.010, `${side} ring PIP sinks below its base at ${time}s`);
      }
      if (ringDepth >= 1) {
        const ring = links(chains[1]);
        const slopes = ring.map(link => Math.atan2(-link.y, -link.z));
        assert.ok(slopes[0] < slopes[1] && slopes[1] < slopes[2] && slopes[2] < Math.PI / 2);
        assert.ok(ring[0].angleTo(ring[1]) < Math.PI / 4, `${side} ring finger folds at ${time}s`);
        for (const [i, chain] of chains.entries()) {
          const limit = i === 0 ? 0.002 : 0.0001;
          links(chain).forEach((link, j) => assert.ok(Math.abs(link.length() - bind[i][j]) < limit));
        }
      }
    }
  }
  rigs.dispose();
});

test('measure 31 of pray generates the E and G-sharp dyad and holds both contacts', async () => {
  const bytes = await readFile(asset);
  const { scene } = await new GLTFLoader().parseAsync(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), '');
  const rigs = createPianoHands(scene);
  const rig = rigs.right, hand = new Group(), pivot = new Vector3(...WRIST), point = new Vector3();
  hand.add(rig.root);
  const { notes } = prepareMotion([
    [0.6, 64, 1], [1.1, 73, 3], [1.1, 76, 5], [1.6, 76, 3], [1.6, 80, 5],
  ].map(([time, midi, finger]) => ({ ...note(time, midi, finger, 'right'), duration: 0.475 })));
  const nearby = keys.filter(key => key.midiNote >= 70 && key.midiNote <= 85);
  let held = 0;
  for (let sample = -12; sample <= 108; sample++) {
    const time = 1.6 + sample * 0.005;
    const frame = evaluate(notes, time, 'scale', 'connected', 'smooth', true).right;
    hand.rotation.set(...frame.rotation);
    hand.position.fromArray(frame.position).add(pivot).sub(pivot.clone().applyQuaternion(hand.quaternion));
    const { elbow, wrist } = forearmEndpoints(frame.position, 'right', frame.forearmGuide);
    rig.pose(frame, new Vector3(...elbow).sub(new Vector3(...wrist)), hand.quaternion);
    hand.updateMatrixWorld(true);
    if (keyDepth(frame, 80) > 0) {
      held++;
      for (const [midi, finger] of [[76, 3], [80, 5]]) {
        assert.ok(proximalPitch(rig.root, finger) <= 50 * Math.PI / 180 + tolerance);
        const key = keys[midi - 21];
        const contact = rig.contacts[finger].getWorldPosition(point);
        assert.ok(Math.abs(contact.y - (key.target[1] - keyDepth(frame, midi) * TRAVEL)) < tolerance);
        assert.ok(Math.abs(contact.x - key.target[0]) < key.width / 2);
        assert.ok(Math.abs(contact.z - key.z) < key.length / 2);
      }
    }
    assertSkinClearsKeys(rig.root, nearby, frame, time, 0.003);
  }
  assert.ok(held > 0);
  rigs.dispose();
});

test('the two white-key little-finger strikes in measure 5 stay shallow and clear of raised keys', async () => {
  const bytes = await readFile(asset);
  const { scene } = await new GLTFLoader().parseAsync(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), '');
  const rigs = createPianoHands(scene);
  const rig = rigs.right, hand = new Group(), pivot = new Vector3(...WRIST);
  hand.add(rig.root);
  const beat = 60 / 103;
  const { notes } = prepareMotion([
    [0, 63, 1, 0.75], [0, 73, 5, 0.75], [0.75, 68, 3, 0.75], [0.75, 72, 5, 0.75],
    [1.5, 70, 4, 0.5], [2, 63, 1, 0.75], [2, 72, 5, 0.75], [2.75, 63, 2, 0.75],
  ].map(([at, midi, finger, length]) => ({ ...note(0.6 + at * beat, midi, finger, 'right'), duration: length * beat * 0.95 })));
  const checked = keys.filter(key => key.midiNote >= 61 && key.midiNote <= 75);
  const point = new Vector3();
  for (const at of [0.75, 2]) {
    let pressed = 0;
    for (let sample = -8; sample <= Math.round((beat * 0.75 + 0.07) * 200); sample++) {
      const time = 0.6 + at * beat + sample * 0.005;
      const frame = evaluate(notes, time, 'scale', 'connected', 'smooth', true).right;
      hand.rotation.set(...frame.rotation);
      hand.position.fromArray(frame.position).add(pivot).sub(pivot.clone().applyQuaternion(hand.quaternion));
      const { elbow, wrist } = forearmEndpoints(frame.position, 'right', frame.forearmGuide);
      rig.pose(frame, new Vector3(...elbow).sub(new Vector3(...wrist)), hand.quaternion);
      hand.updateMatrixWorld(true);
      const depth = keyDepth(frame, 72);
      if (depth > 0) {
        pressed++;
        assert.ok(proximalPitch(rig.root, 5) < 36 * Math.PI / 180, `little finger drops at ${time}s`);
        const contact = rig.contacts[5].getWorldPosition(point), key = keys[72 - 21];
        assert.ok(Math.abs(contact.y - (key.target[1] - depth * TRAVEL)) < tolerance);
        assert.ok(Math.abs(contact.x - key.target[0]) < key.width / 2);
        assert.ok(Math.abs(contact.z - key.z) < key.length / 2);
      }
      assertSkinClearsKeys(rig.root, checked, frame, time, 0.003);
    }
    assert.ok(pressed > 0);
  }
  rigs.dispose();
});

test('non-thumb strikes redistribute steep knuckle bends across the outer joints', async () => {
  const bytes = await readFile(asset);
  const { scene } = await new GLTFLoader().parseAsync(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), '');
  const rigs = createPianoHands(scene);
  const pivot = new Vector3(...WRIST), point = new Vector3();
  // Compact mixed-key grips expose the steep bends on both inner and outer fingers.
  const chords = [[[63, 2], [67, 5]], [[80, 3], [82, 4], [84, 5]], [[65, 2], [68, 4]]];
  for (const side of ['right', 'left']) {
    const rig = rigs[side], hand = new Group();
    hand.add(rig.root);
    const midi = value => side === 'right' ? value : 112 - value;
    for (const chord of chords) {
      const { notes } = prepareMotion(chord.map(([pitch, finger]) => note(1, midi(pitch), finger, side)));
      const checked = keys.filter(key => notes.some(note => Math.abs(key.midiNote - note.midiNote) <= 3));
      for (let sample = 1; sample < 40; sample++) {
        const time = 1 + sample * 0.005;
        const frame = evaluate(notes, time, 'scale', 'connected', 'smooth', true)[side];
        hand.rotation.set(...frame.rotation);
        hand.position.fromArray(frame.position).add(pivot).sub(pivot.clone().applyQuaternion(hand.quaternion));
        const { elbow, wrist } = forearmEndpoints(frame.position, side, frame.forearmGuide);
        rig.pose(frame, new Vector3(...elbow).sub(new Vector3(...wrist)), hand.quaternion);
        hand.updateMatrixWorld(true);
        for (const active of frame.activeNotes) {
          const pitch = proximalPitch(rig.root, active.finger);
          assert.ok(pitch <= 50 * Math.PI / 180 + tolerance,
            `${side} finger ${active.finger} drops ${pitch * 180 / Math.PI}° from its knuckle at ${time}s on ${active.midiNote}`);
          const key = keys[active.midiNote - 21], contact = rig.contacts[active.finger].getWorldPosition(point);
          assert.ok(Math.abs(contact.y - (key.target[1] - keyDepth(frame, active.midiNote) * TRAVEL)) < tolerance);
          assert.ok(Math.abs(contact.x - key.target[0]) < key.width / 2);
          assert.ok(Math.abs(contact.z - key.z) < key.length / 2);
        }
        // The fleshy pad can compress slightly on the played key.
        assertSkinClearsKeys(rig.root, checked, frame, time, 0.003);
      }
    }
  }
  rigs.dispose();
});

test('measure 2 rejects white-key placements that fold the playing fingers back', async () => {
  const bytes = await readFile(asset);
  const { scene } = await new GLTFLoader().parseAsync(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), '');
  const rigs = createPianoHands(scene);
  const rig = rigs.right, hand = new Group(), pivot = new Vector3(...WRIST);
  hand.add(rig.root);
  const step = 60 / 103 / 4;
  const passage = [
    [0, 60, 1, 1], [0, 65, 2, 1], [1, 67, 3, 1], [2, 68, 4, 2], [4, 68, 4, 2],
    [6, 68, 4, 3], [6, 65, 2, 3], [9, 65, 2, 1],
  ];
  const { notes } = prepareMotion(passage.map(([start, midi, finger, length]) => ({
    ...note(0.6 + start * step, midi, finger, 'right'), duration: length * step * 0.95,
  })));
  const chains = digitNames.slice(1).map((name, i) => ['proximal', 'middle', 'distal']
    .map(part => rig.root.getObjectByName(name + part + 'R')).concat(rig.contacts[i + 2]));
  const nearbyKeys = keys.filter(key => key.midiNote >= 57 && key.midiNote <= 74);
  const point = node => node.getWorldPosition(new Vector3());
  let fullyPressed = 0;
  for (let sample = -24; sample <= Math.ceil(10 * step * 200); sample++) {
    const time = 0.6 + sample / 200;
    const frame = evaluate(notes, time, 'scale', 'connected', 'smooth', false).right;
    hand.rotation.set(...frame.rotation);
    hand.position.fromArray(frame.position).add(pivot).sub(pivot.clone().applyQuaternion(hand.quaternion));
    const { elbow, wrist } = forearmEndpoints(frame.position, 'right', frame.forearmGuide);
    rig.pose(frame, new Vector3(...elbow).sub(new Vector3(...wrist)), hand.quaternion);
    hand.updateMatrixWorld(true);
    if (sample >= 4 && sample <= 14) assertSkinClearsKeys(rig.root, nearbyKeys, frame, time);
    for (const active of frame.activeNotes) {
      const depth = keyDepth(frame, active.midiNote);
      if (active.finger > 1) {
        const positions = chains[active.finger - 2].map(point);
        const links = positions.slice(1).map((position, i) => position.clone().sub(positions[i]));
        assert.ok(links[0].dot(links[1]) > 0 && links[1].dot(links[2]) > 0,
          `finger ${active.finger} folds back at ${time}s`);
      }
      if (depth === 0) continue;
      const key = keys[active.midiNote - 21];
      const contact = point(rig.contacts[active.finger]);
      assert.ok(Math.abs(contact.y - (key.target[1] - depth * TRAVEL)) < tolerance);
      assert.ok(Math.abs(contact.x - key.target[0]) < key.width / 2);
      assert.ok(Math.abs(contact.z - key.z) < key.length / 2);
      if (active.finger === 2 && depth === 1 && time < 0.6 + step) fullyPressed++;
    }
  }
  assert.ok(fullyPressed > 0);
  rigs.dispose();
});

test('free fingers retain their lateral order beside mixed-key chords in both hands', async () => {
  const bytes = await readFile(asset);
  const { scene } = await new GLTFLoader().parseAsync(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), '');
  const rigs = createPianoHands(scene);
  const pivot = new Vector3(...WRIST), point = new Vector3();
  for (const side of ['right', 'left']) {
    const rig = rigs[side], hand = new Group();
    const sign = side === 'right' ? 1 : -1;
    hand.add(rig.root);
    const landmarks = digitNames.slice(1).map((name, i) => ['middle', 'distal']
      .map(part => rig.root.getObjectByName(name + part + 'R')).concat(rig.contacts[i + 2]));
    // The ring finger reaches a black key in the first grip. In the second,
    // the index and ring fingers are free between extended neighbors.
    for (const chord of [[[59, 1], [68, 4]], [[68, 1], [77, 3], [80, 5]]]) {
      const { notes } = prepareMotion(chord.map(([midi, finger]) => ({
        ...note(1, side === 'right' ? midi : 112 - midi, finger, side), duration: 0.3,
      })));
      const low = Math.min(...notes.map(note => note.midiNote));
      const high = Math.max(...notes.map(note => note.midiNote));
      const nearby = keys.filter(key => key.midiNote >= low - 6 && key.midiNote <= high + 6);
      for (let sample = -14; sample <= 38; sample++) {
        const time = 1 + sample / 100;
        const frame = evaluate(notes, time, 'scale', 'connected', 'smooth', true)[side];
        hand.rotation.set(...frame.rotation);
        hand.position.fromArray(frame.position).add(pivot).sub(pivot.clone().applyQuaternion(hand.quaternion));
        const { elbow, wrist } = forearmEndpoints(frame.position, side, frame.forearmGuide);
        rig.pose(frame, new Vector3(...elbow).sub(new Vector3(...wrist)), hand.quaternion);
        hand.updateMatrixWorld(true);
        if ([0, 2, 12, 33].includes(sample)) assertSkinClearsKeys(rig.root, nearby, frame, time);
        for (let i = 1; i < landmarks.length; i++) {
          for (const [j, outer] of landmarks[i].entries()) {
            const innerX = landmarks[i - 1][j].getWorldPosition(point).x;
            assert.ok(sign * (outer.getWorldPosition(point).x - innerX) >= -0.0001,
              `${side} fingers ${i + 1}/${i + 2} swap order at joint ${j} at ${time}s`);
          }
        }
        for (const active of frame.activeNotes) {
          const depth = keyDepth(frame, active.midiNote);
          if (depth === 0) continue;
          const key = keys[active.midiNote - 21];
          const contact = rig.contacts[active.finger].getWorldPosition(point);
          assert.ok(Math.abs(contact.y - (key.target[1] - depth * TRAVEL)) < tolerance);
          assert.ok(Math.abs(contact.x - key.target[0]) < key.width / 2);
          assert.ok(Math.abs(contact.z - key.z) < key.length / 2);
        }
      }
    }
  }
  rigs.dispose();
});

test('the last two chords of measure 44 keep the hand clear of adjacent keys', async () => {
  const bytes = await readFile(asset);
  const { scene } = await new GLTFLoader().parseAsync(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), '');
  const rigs = createPianoHands(scene);
  const rig = rigs.right, hand = new Group(), pivot = new Vector3(...WRIST);
  hand.add(rig.root);
  const beat = 60 / 103;
  const first = 1 + 2 * beat, last = first + beat, next = last + beat;
  const passage = [
    [first - beat / 4, 81, 5, beat / 4 - 0.010],
    ...[[69, 1], [76, 3], [81, 5]].map(([midi, finger]) => [first, midi, finger, beat * 0.95]),
    ...[[68, 1], [77, 3], [80, 5]].map(([midi, finger]) => [last, midi, finger, beat * 0.95]),
    [next, 61, 1, beat * 0.95 / 4], [next, 66, 2, beat * 0.95 / 4],
    [next + beat / 4, 68, 4, beat * 0.95 / 4],
  ];
  const { notes } = prepareMotion(passage.map(([time, midi, finger, duration]) => ({
    ...note(time, midi, finger, 'right'), duration,
  })));
  const checked = keys.filter(key => key.midiNote >= 60 && key.midiNote <= 88);
  const chains = [1, 3, 5].map(finger => (finger === 1 ? ['cmc', 'proximal', 'distal'] : ['proximal', 'middle', 'distal'])
    .map(part => rig.root.getObjectByName(digitNames[finger - 1] + part + 'R')).concat(rig.contacts[finger]));
  const point = object => object.getWorldPosition(new Vector3());
  const lengths = chain => chain.slice(1).map((joint, i) => point(joint).distanceTo(point(chain[i])));
  const bind = chains.map(lengths);
  for (let sample = -28; sample <= Math.round((beat * 0.95 + 0.16) * 200); sample++) {
    const time = last + sample / 200;
    const frame = evaluate(notes, time, 'scale', 'connected', 'smooth', true).right;
    hand.rotation.set(...frame.rotation);
    hand.position.fromArray(frame.position).add(pivot).sub(pivot.clone().applyQuaternion(hand.quaternion));
    const { elbow, wrist } = forearmEndpoints(frame.position, 'right', frame.forearmGuide);
    rig.pose(frame, new Vector3(...elbow).sub(new Vector3(...wrist)), hand.quaternion);
    hand.updateMatrixWorld(true);
    assertSkinClearsKeys(rig.root, checked, frame, time);
    if (sample >= 12 && sample <= 100) {
      assert.equal(frame.activeNotes.length, 3);
      for (const active of frame.activeNotes) {
        const key = checked.find(key => key.midiNote === active.midiNote);
        const contact = point(rig.contacts[active.finger]);
        assert.ok(Math.abs(contact.y - (key.target[1] - keyDepth(frame, active.midiNote) * TRAVEL)) < tolerance);
        assert.ok(Math.abs(contact.x - key.target[0]) < key.width / 2);
        assert.ok(Math.abs(contact.z - key.z) < key.length / 2);
      }
      chains.forEach((chain, i) => lengths(chain).forEach((length, j) => {
        assert.ok(Math.abs(length - bind[i][j]) < 0.001, `finger ${i} link length changed at ${time}s`);
      }));
    }
  }
  rigs.dispose();
});

test('an inner white finger curls progressively beside a black-key strike', async () => {
  const bytes = await readFile(asset);
  const { scene } = await new GLTFLoader().parseAsync(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), '');
  const rigs = createPianoHands(scene);
  const pivot = new Vector3(...WRIST);
  for (const side of ['right', 'left']) {
    const rig = rigs[side], hand = new Group();
    hand.add(rig.root);
    const chain = ['middleproximalR', 'middlemiddleR', 'middledistalR']
      .map(name => rig.root.getObjectByName(name)).concat(rig.contacts[3]);
    const point = object => object.getWorldPosition(new Vector3());
    const segments = () => chain.slice(1).map((joint, i) => point(joint).sub(point(chain[i])));
    const bind = segments().map(segment => segment.length());
    for (const pitches of [[61, 64, 67], [61, 64, 69], [66, 71, 74]]) {
      const midi = pitches.map(value => side === 'right' ? value : 112 - value);
      const { notes } = prepareMotion(midi.map((value, i) => ({ ...note(1, value, [2, 3, 5][i], side), duration: 0.3 })));
      const checked = keys.filter(key => key.midiNote >= Math.min(...midi) - 4 && key.midiNote <= Math.max(...midi) + 4);
      for (const time of [0.94, 0.98, 1, 1.02, 1.04, 1.06, 1.10, 1.30, 1.33, 1.37, 1.42]) {
        const frame = evaluate(notes, time, 'scale', 'connected', 'smooth', true)[side];
        hand.rotation.set(...frame.rotation);
        hand.position.fromArray(frame.position).add(pivot).sub(pivot.clone().applyQuaternion(hand.quaternion));
        const { elbow, wrist } = forearmEndpoints(frame.position, side, frame.forearmGuide);
        rig.pose(frame, new Vector3(...elbow).sub(new Vector3(...wrist)), hand.quaternion);
        hand.updateMatrixWorld(true);
        for (const active of frame.activeNotes) {
          const depth = keyDepth(frame, active.midiNote);
          if (depth <= 0) continue;
          const key = keys.find(key => key.midiNote === active.midiNote);
          const contact = point(rig.contacts[active.finger]);
          assert.ok(Math.abs(contact.y - (key.target[1] - depth * TRAVEL)) < tolerance);
          assert.ok(Math.abs(contact.x - key.target[0]) < key.width / 2);
          assert.ok(Math.abs(contact.z - key.z) < key.length / 2);
        }
        if (time >= 1.04 && time <= 1.3) {
          const links = segments();
          if (keyDepth(frame, midi[1]) >= 1) {
            links.forEach((link, i) => assert.ok(Math.abs(link.length() - bind[i]) < 0.0001,
              `${side} ${midi.join('/')} link ${i} changes length at ${time}s`));
          }
          const pitch = links.map(link => Math.atan2(-link.y, -link.z));
          assert.ok(pitch[0] > 0 && pitch[0] < Math.PI / 6 && pitch[0] < pitch[1] &&
            pitch[1] < pitch[2] && pitch[2] < Math.PI / 2, `${side} middle finger folds at ${time}s`);
        }
        assertSkinClearsKeys(rig.root, checked, frame, time);
      }
    }
  }
  rigs.dispose();
});

test('right-hand reaches use measured link lengths and independent knuckle correctives', async () => {
  const bytes = await readFile(asset);
  const { scene } = await new GLTFLoader().parseAsync(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), '');
  const rigs = createPianoHands(scene);
  const skin = scene.getObjectByName('SkinR');
  const leftSkin = rigs.left.root.getObjectByName('SkinR');
  const spread = skin.morphTargetDictionary['Spread.outer'];
  assert.ok(Number.isInteger(spread));
  const hand = new Group();
  hand.add(scene);
  const chains = digitNames.map((digit, i) => (i === 0 ? ['cmc', 'proximal', 'distal'] : ['proximal', 'middle', 'distal'])
    .map(part => scene.getObjectByName(digit + part + 'R')).concat(rigs.right.contacts[i + 1]));
  const lengths = chain => chain.slice(1).map((bone, i) =>
    chain[i].getWorldPosition(new Vector3()).distanceTo(bone.getWorldPosition(new Vector3())));
  const rest = chains.map(lengths);
  const cases = [
    ...[0.9, 0.97, 1, 1.02, 1.1, 1.2, 1.23, 1.28, 1.34].map(time => ({
      events: [note(1, 60, 1, 'right'), note(1, 72, 5, 'right')], time, limit: 0.0055, spreadWeight: 1,
    })),
    { events: [note(1, 60, 2, 'right')], time: 1.1, limit: 0.0001, graduatedCurl: true },
    ...[[[60, 5]], [[60, 2], [64, 4], [67, 5]]].map(grip => ({
      events: grip.map(([midi, finger]) => note(1, midi, finger, 'right')),
      time: 1.1, graduatedCurl: true,
    })),
    { events: [60, 62, 64, 65, 67].map((midi, i) => note(0.4 + 0.2 * i, midi, [1, 2, 3, 1, 2][i], 'right')), time: 1.08, limit: 0.005 },
    ...[[61, 65, 73], [68, 72, 80]].flatMap(pitches => {
      const events = pitches.map((midi, i) => note(1, midi, [1, 3, 5][i], 'right'));
      return [0.94, 0.98, 1, 1.02, 1.1, 1.2, 1.23, 1.26, 1.28, 1.34].map(time => ({
        events, time, mixedOctave: true,
      }));
    }),
  ];
  for (const { events, time, limit, spreadWeight = 0, mixedOctave, graduatedCurl } of cases) {
    const frame = evaluate(prepareMotion(events).notes, time, 'scale', 'connected', 'smooth', true).right;
    hand.rotation.set(...frame.rotation);
    const pivot = new Vector3(...WRIST);
    hand.position.fromArray(frame.position).add(pivot).sub(pivot.clone().applyQuaternion(hand.quaternion));
    const { elbow, wrist } = forearmEndpoints(frame.position, 'right', frame.forearmGuide);
    rigs.right.pose(frame, new Vector3(...elbow).sub(new Vector3(...wrist)), hand.quaternion);
    hand.updateMatrixWorld(true);
    for (const active of frame.activeNotes) {
      const i = active.finger - 1;
      const pressingOctave = spreadWeight && keyDepth(frame, active.midiNote) > 0;
      const linkLimit = pressingOctave ? (active.finger === 1 ? 0.0001 : 0.002)
        : mixedOctave && time >= 1 && time <= 1.26 ? 0.0001 : limit;
      if (linkLimit !== undefined) {
        assert.ok(lengths(chains[i]).every((value, k) => Math.abs(value - rest[i][k]) < linkLimit),
          `link length outside reach tolerance for MIDI ${active.midiNote} at ${time}s`);
      }
      if (graduatedCurl) {
        const proximal = proximalPitch(scene, active.finger);
        const pip = chains[i][1].getWorldPosition(new Vector3());
        const dip = chains[i][2].getWorldPosition(new Vector3());
        const middle = Math.asin(pip.sub(dip).normalize().y);
        const pad = rigs.right.contacts[active.finger].getWorldPosition(new Vector3());
        const distal = Math.asin(dip.sub(pad).normalize().y);
        assert.ok(proximal < Math.PI / 6 && proximal < middle && middle < distal,
          `finger ${active.finger} should curl progressively toward the key`);
      }
      if (mixedOctave && keyDepth(frame, active.midiNote) > 0) {
        const at = frame.activeNotes.indexOf(active);
        const contact = rigs.right.contacts[active.finger].getWorldPosition(new Vector3());
        const [x, y, z] = frame.targets[at];
        assert.ok(Math.abs(contact.x - x) < tolerance);
        assert.ok(Math.abs(contact.y - (y - keyDepth(frame, active.midiNote) * TRAVEL)) < tolerance);
        if (active.finger !== 3) {
          assert.ok(Math.abs(contact.z - z) < tolerance);
        } else {
          const blackKey = keys.find(key => key.black);
          assert.ok(contact.z < blackKey.z + blackKey.length / 2);
        }
      }
      if (pressingOctave && active.finger === 5) {
        const pad = rigs.right.contacts[5].getWorldPosition(new Vector3());
        const padToJoint = chains[i][2].getWorldPosition(new Vector3()).sub(pad).normalize();
        assert.ok(padToJoint.y > Math.sin(18 * Math.PI / 180), `little finger lies flat at ${time}s`);
        assert.ok(fingerBend(scene, 5) >= 23.9 * Math.PI / 180);
      }
    }
    assert.ok(skin.morphTargetInfluences.some(weight => weight > 0));
    if (!mixedOctave) assert.equal(skin.morphTargetInfluences[spread], spreadWeight);
    assert.ok(leftSkin.morphTargetInfluences.every(weight => weight === 0));
    if (spreadWeight) {
      for (const [name, finger, midi] of [['thumb', 1, 60], ['little', 5, 72]]) {
        const index = skin.morphTargetDictionary[`Press.${name}`];
        assert.ok(Number.isInteger(index));
        const depth = keyDepth(frame, midi);
        assert.ok(Math.abs(skin.morphTargetInfluences[index] - depth) < tolerance);
        if (depth === 0) continue;
        const key = keys.find(key => key.midiNote === midi);
        const contact = rigs.right.contacts[finger].getWorldPosition(new Vector3());
        assert.ok(Math.abs(contact.y - (key.target[1] - depth * TRAVEL)) < tolerance);
        assert.ok(Math.abs(contact.x - key.target[0]) < key.width / 2);
        assert.ok(Math.abs(contact.z - key.z) < key.length / 2);
      }
    }
    assertSkinClearsKeys(scene, keys, frame, time);
  }
  rigs.dispose();
});
