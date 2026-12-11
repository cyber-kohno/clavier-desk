import { Bone, Box3, Float32BufferAttribute, MathUtils, Matrix4, MeshStandardMaterial, Quaternion, SkinnedMesh, Vector3, type BufferGeometry, type Material, type Object3D } from 'three';
import { clone } from 'three/addons/utils/SkeletonUtils.js';
import { fingers, MAX_FINGER_PRESS_PITCH, pointsForPose, type Finger, type Hand } from '../../domain/motion/fingers.ts';
import { BLACK_KEY_FRONT as blackKeyFront, FRONT_WHITE_PAD_DEPTH as whitePadDepth, keys, openWhiteSide } from '../../domain/motion/keyboard.ts';
import { isMixedLittleDyad, OPEN_REAR_WHITE_INSET, type Contact } from '../../domain/motion/chords.ts';
import { handPointWorld } from '../../domain/motion/movement.ts';
import { HOVER, TRAVEL, type HandFrame } from '../../domain/motion/motion.ts';

const digitNames = ['thumb', 'index', 'middle', 'ring', 'little'] as const;
const idlePalmShape = 'Relax.palm';
const up = new Vector3(0, 1, 0);
const right = new Vector3(1, 0, 0);
const towardPlayer = new Vector3(0, 0, 1);
const palmClearance = 0.026;
// Keep the wrist raised and let the back of the hand rise further at the knuckles.
const wristRise = 0.0115;
const whiteKeyPalmDrop = 0.006;
const blackKeyPalmDrop = 0.003;

const pressBendTangent = Math.tan(24 * Math.PI / 180);
const restBendTangent = Math.tan(34 * Math.PI / 180);
const maxPressPitch = 42 * Math.PI / 180;
const maxMixedOuterPressPitch = 35 * Math.PI / 180;
const maxMixedOuterJointBend = 75 * Math.PI / 180;
const restPadRetraction = 0.006;
const restPadDrop = 0.015;
const travellingPadDrop = 0.010;
const betweenBlackKeysDepth = blackKeyFront - 0.0035;

function isRearWhiteContact(midiNote: number, target: Contact['target']) {
  const key = keys[midiNote - keys[0].midiNote];
  // Near a side of the white key, the planned point may not leave enough room
  // for the skin. The narrow slot is usable when the pad enters near the center.
  return key && !key.black && target[2] < blackKeyFront &&
    Math.abs(target[0] - key.target[0]) < 0.0015;
}

function canUseRearWhiteContact(frame: HandFrame, index: number) {
  return isRearWhiteContact(frame.activeNotes[index].midiNote, frame.targets[index]);
}

function isRecessedOctave(contacts: readonly Contact[]) {
  if (contacts.length !== 3) return false;
  const thumb = contacts.find(contact => contact.finger === 1);
  const middle = contacts.find(contact => contact.finger === 3);
  const little = contacts.find(contact => contact.finger === 5);
  if (!thumb || !middle || !little ||
      !keys[thumb.midiNote - keys[0].midiNote]?.black ||
      !keys[little.midiNote - keys[0].midiNote]?.black ||
      !isRearWhiteContact(middle.midiNote, middle.target)) return false;
  const span = little.midiNote - thumb.midiNote;
  const interval = middle.midiNote - thumb.midiNote;
  // The middle finger needs an open side toward the thumb.
  return Math.abs(span) === 12 && interval === span / 3 &&
    !keys[middle.midiNote - Math.sign(span) - keys[0].midiNote]?.black;
}

function joint(nodes: Map<string, Object3D>, name: string) {
  const bone = nodes.get(name);
  if (!(bone instanceof Bone)) throw new Error(`Missing piano hand bone: ${name}`);
  const position = bone.getWorldPosition(new Vector3());
  const rotation = bone.getWorldQuaternion(new Quaternion());
  return { bone, position, rotation };
}

type Joint = ReturnType<typeof joint>;

// Distance along one side of a triangle to the perpendicular from its third vertex.
function projection(distance: number, first: number, second: number) {
  return (distance * distance + first * first - second * second) / (2 * distance);
}

const thumbMcpShare = 0.63;
const maxThumbCurl = 110 * Math.PI / 180;
const comfortableThumbCurl = 0.55;

function thumbTuck(opposition: number, hover: number) {
  return Math.min(1, 2 * opposition) * hover ** 0.28;
}

function thumbSpanSquared([a, b, c]: number[], curl: number, mcpShare = thumbMcpShare) {
  return a * a + b * b + c * c + 2 * (
    a * b * Math.cos(mcpShare * curl) + b * c * Math.cos((1 - mcpShare) * curl) + a * c * Math.cos(curl)
  );
}

export function disposePianoHandModels(...roots: Object3D[]) {
  const geometries = new Set<BufferGeometry>();
  const materials = new Set<Material>();
  const skeletons = new Set<SkinnedMesh['skeleton']>();
  for (const root of roots) {
    root.traverse(object => {
      if (!(object instanceof SkinnedMesh)) return;
      geometries.add(object.geometry);
      skeletons.add(object.skeleton);
      for (const material of Array.isArray(object.material) ? object.material : [object.material]) {
        materials.add(material);
      }
    });
    root.removeFromParent();
  }
  for (const geometry of geometries) geometry.dispose();
  for (const skeleton of skeletons) skeleton.dispose();
  for (const material of materials) material.dispose();
}

function addIdlePalmShape(skin: SkinnedMesh) {
  const wrist = skin.skeleton.bones.find(bone => bone.userData.name === 'hand.R');
  const { morphTargetDictionary, morphTargetInfluences } = skin;
  if (!wrist || !morphTargetDictionary || !morphTargetInfluences ||
      morphTargetDictionary[idlePalmShape] !== undefined) return;
  const { geometry } = skin;
  const { position: positionMorphs, normal: normalMorphs } = geometry.morphAttributes;
  if (!geometry.morphTargetsRelative || !positionMorphs || !normalMorphs ||
      positionMorphs.length !== normalMorphs.length || positionMorphs.length !== morphTargetInfluences.length) return;
  const position = geometry.getAttribute('position');
  const normal = geometry.getAttribute('normal');
  if (!position || !normal) return;
  const origin = skin.worldToLocal(wrist.getWorldPosition(new Vector3()));
  const positions = new Float32BufferAttribute(new Float32Array(position.count * 3), 3);
  const normals = new Float32BufferAttribute(new Float32Array(normal.count * 3), 3);
  positions.name = normals.name = idlePalmShape;
  // Taper the outer palm between the wrist and the fifth knuckle. The
  // authored wrist, webbing and fingertip geometry lie outside this band.
  const offset = (x: number, z: number) => -0.006 * MathUtils.smoothstep(x, 0.022, 0.043) *
    MathUtils.smoothstep(z, 0.012, 0.031) * (1 - MathUtils.smoothstep(z, 0.045, 0.065));
  const webOffset = (x: number, z: number) => (
    0.006 * (1 - MathUtils.smoothstep(Math.abs(x - 0.011), 0.002, 0.007)) +
    0.005 * (1 - MathUtils.smoothstep(Math.abs(x - 0.033), 0.002, 0.007))
  ) * MathUtils.smoothstep(z, 0.068, 0.085) * (1 - MathUtils.smoothstep(z, 0.092, 0.111));
  const transformed = new Vector3();
  const epsilon = 0.0001;
  for (let index = 0; index < position.count; index++) {
    const x = position.getX(index) - origin.x, z = origin.z - position.getZ(index);
    const shift = offset(x, z);
    const webShift = webOffset(x, z);
    if (shift === 0 && webShift === 0) continue;
    positions.setXYZ(index, shift, 0, webShift);
    // Transform authored normals with the inverse transpose of the surface deformation.
    const xx = 1 + (offset(x + epsilon, z) - offset(x - epsilon, z)) / (2 * epsilon);
    const xz = (offset(x, z - epsilon) - offset(x, z + epsilon)) / (2 * epsilon);
    const zx = (webOffset(x + epsilon, z) - webOffset(x - epsilon, z)) / (2 * epsilon);
    const zz = 1 + (webOffset(x, z - epsilon) - webOffset(x, z + epsilon)) / (2 * epsilon);
    const determinant = xx * zz - xz * zx;
    const nx = normal.getX(index), ny = normal.getY(index), nz = normal.getZ(index);
    transformed.set((zz * nx - zx * nz) / determinant, ny, (xx * nz - xz * nx) / determinant).normalize();
    normals.setXYZ(index, transformed.x - nx, transformed.y - ny, transformed.z - nz);
  }
  morphTargetDictionary[idlePalmShape] = positionMorphs.length;
  positionMorphs.push(positions);
  normalMorphs.push(normals);
  morphTargetInfluences.push(0);
}

export function createPianoHands(root: Object3D) {
  const models = [root];
  try {
    const materials = new Set<MeshStandardMaterial>();
    root.updateMatrixWorld(true);
    root.traverse(object => {
      if (!(object instanceof SkinnedMesh)) return;
      if (object.userData.name === 'Skin.R') addIdlePalmShape(object);
      // A posed hand can move outside its bind-pose bounds.
      object.frustumCulled = false;
      for (const material of Array.isArray(object.material) ? object.material : [object.material]) {
        if (material instanceof MeshStandardMaterial) materials.add(material);
      }
    });
    for (const material of materials) material.color.multiplyScalar(0.84);
    // Geometry and materials stay shared, while each hand gets its own bones.
    const leftModel = clone(root);
    models.push(leftModel);
    const right = createPianoHand(root, 'right');
    const left = createPianoHand(leftModel, 'left');
    return { left, right, dispose() { disposePianoHandModels(...models); } };
  } catch (error) {
    disposePianoHandModels(...models);
    throw error;
  }
}

function createPianoHand(root: Object3D, side: Hand) {
  const mirror = side === 'left' ? -1 : 1;
  root.updateMatrixWorld(true);
  const nodes = new Map<string, Object3D>();
  // GLTFLoader sanitizes Object3D names for animation track paths.
  root.traverse(object => nodes.set(object.userData.name ?? object.name, object));
  const skin = nodes.get('Skin.R');
  const flex = skin instanceof SkinnedMesh ? skin.morphTargetInfluences : undefined;
  const spreadCorrective = skin instanceof SkinnedMesh ? skin.morphTargetDictionary?.['Spread.outer'] : undefined;
  const relaxedPalm = skin instanceof SkinnedMesh ? skin.morphTargetDictionary?.[idlePalmShape] : undefined;
  const forearm = joint(nodes, 'forearm.R');
  const palm = joint(nodes, 'hand.R');
  const gripTilt = new Quaternion();
  const gripRotation = new Quaternion();
  const palmRotation = new Quaternion();
  const forearmAxis = palm.position.clone().sub(forearm.position);
  const forearmLength = forearmAxis.length();
  forearmAxis.normalize();

  const digits = fingers.map(finger => {
    const name = digitNames[finger - 1];
    const [upper, middle, distal] = (finger === 1 ? ['cmc', 'proximal', 'distal'] : ['proximal', 'middle', 'distal'])
      .map(part => joint(nodes, `${name}.${part}.R`));
    const contact = nodes.get(`Contact.${name}.R`);
    if (!contact || contact.parent !== distal.bone) throw new Error(`Missing piano hand contact: ${name}`);
    const upperAxis = middle.position.clone().sub(upper.position);
    const middleAxis = distal.position.clone().sub(middle.position);
    const padAxis = contact.getWorldPosition(new Vector3()).sub(distal.position);
    return {
      finger, upper, middle, distal, contact, reachTarget: new Vector3(), reachHover: 1,
      chain: Array.from({ length: 4 }, () => new Vector3()),
      playing: false, splayCorrection: 0,
      padCorrective: skin instanceof SkinnedMesh ? skin.morphTargetDictionary?.[`Press.${name}`] : undefined,
      lengths: [upperAxis.length(), middleAxis.length(), padAxis.length()],
      upperAxis: upperAxis.normalize(), middleAxis: middleAxis.normalize(), padAxis: padAxis.normalize(),
    };
  });
  const thumb = digits[0];
  const thumbNail = nodes.get('Nail.thumb.R');
  if (!thumbNail) throw new Error('Missing piano hand thumb nail');
  // The authored nail and contact mark opposite sides of the thumb. Recover
  // the pad-facing direction in bind space before mirroring the hand.
  const bindPadFacing = thumb.contact.getWorldPosition(new Vector3())
    .sub(new Box3().setFromObject(thumbNail, true).getCenter(new Vector3())).normalize();
  const thumbFrame = new Matrix4();
  const thumbAcross = new Vector3();
  const thumbSide = new Vector3();
  function thumbBasis(along: Vector3, facing: Vector3, rotation: Quaternion) {
    thumbSide.copy(facing).addScaledVector(along, -facing.dot(along)).normalize();
    thumbAcross.crossVectors(along, thumbSide);
    return rotation.setFromRotationMatrix(thumbFrame.makeBasis(along, thumbSide, thumbAcross));
  }
  const thumbBind = [thumb.upperAxis, thumb.middleAxis, thumb.padAxis].map((axis, i) =>
    thumbBasis(axis, bindPadFacing, new Quaternion()).invert().multiply([thumb.upper, thumb.middle, thumb.distal][i].rotation)
  );
  // Measure the authored right hand before reflecting the left instance.
  // The solver can then use the same joint axes and thumb motion on both sides.
  root.scale.x *= mirror;

  const armRoot = new Vector3();
  const armRotation = new Quaternion();
  const lift = new Vector3();
  const localTowardPlayer = new Vector3();
  const palmPoint = new Vector3();
  const knucklePoint = new Vector3();
  const elbowDirection = new Vector3();
  const aim = new Vector3();
  const normal = new Vector3();
  let outerPadRoll = 0;
  let octaveGrip = 0;
  let recessedOctaveGrip = 0;
  let upperWhiteOctave = false;
  let whiteOctaveWithInnerFifth = false;
  let postureDrop = 0;
  let mixedWhiteGrip = 0;
  let mixedWhiteFinger: Finger | undefined;
  let mixedDyad = false;
  const littlePalmPivot = new Vector3(0.016, 0.023, 0.087);
  const littlePalmRotation = new Quaternion();
  const wristShift = new Vector3();
  const step = new Vector3();
  const pad = new Vector3();
  const guide = new Vector3();
  const thumbKnuckle = new Vector3();
  const firstJoint = new Vector3();
  const secondJoint = new Vector3();
  const middleAim = new Vector3();
  const lowerAim = new Vector3();
  const upperAim = new Vector3();
  const distalAim = new Vector3();
  const padDirection = new Vector3();
  const forearmInverse = new Quaternion();
  const inverse = new Quaternion();
  const upperRotation = new Quaternion();
  const middleRotation = new Quaternion();
  const distalRotation = new Quaternion();
  const thumbInward = new Vector3();
  const thumbSegment = new Vector3();
  const thumbFacing = new Vector3();
  const orderOutward = new Vector3();
  const orderForward = new Vector3();
  const orderAxis = new Vector3();
  const orderRotation = new Quaternion();
  const orderedDigits = digits.slice(1);
  const curlUp = new Vector3();
  const curlForward = new Vector3();
  const curlFirst = new Vector3();
  const curlSecond = new Vector3();
  const curlEnd = new Vector3();
  const curlMiddle = new Vector3();
  const curlStart = new Vector3();
  const originalPalm = new Vector3();
  const originalWristShift = new Vector3();

  // Solved axes use the hand group's coordinates. Convert each bone to its
  // parent's local transform so even the offset finger pad lands on the target.
  function place(bone: Joint, point: Vector3, rotation: Quaternion, parentPoint: Vector3, parentRotation: Quaternion) {
    inverse.copy(parentRotation).invert();
    bone.bone.position.copy(point).sub(parentPoint).applyQuaternion(inverse);
    bone.bone.quaternion.copy(inverse).multiply(rotation);
  }

  function preserveFingerBend(bendTangent: number) {
    // The base and the joint nearest the pad are already placed. Raise the
    // middle joint only as far as needed to keep a downward bend between them.
    aim.copy(secondJoint).sub(knucklePoint);
    const span = aim.length();
    if (span < 1e-8) return;
    aim.divideScalar(span);
    guide.copy(firstJoint).sub(knucklePoint);
    const along = guide.dot(aim);
    if (along <= 0 || along >= span) return;
    normal.copy(lift).addScaledVector(aim, -lift.dot(aim));
    if (normal.lengthSq() < 1e-10) return;
    normal.normalize();

    // For the two links, tan(bend) = span * height / (along * remaining - height²).
    const area = along * (span - along);
    const height = 2 * bendTangent * area /
      (span + Math.sqrt(span * span + 4 * bendTangent ** 2 * area));
    firstJoint.addScaledVector(normal, Math.max(0, height - guide.dot(normal)));
  }

  function contactDirection(finger: Finger, downward: number) {
    padDirection.copy(localTowardPlayer).negate();
    if (outerPadRoll > 0 && (finger === 1 || finger === 5)) {
      guide.copy(pad).sub(knucklePoint);
      guide.addScaledVector(lift, -guide.dot(lift) / lift.lengthSq()).normalize();
      padDirection.lerp(guide, outerPadRoll).normalize();
    }
    const slope = finger === 1 || finger === 5 ? downward + 1.05 * outerPadRoll : downward;
    padDirection.addScaledVector(lift, -slope / palmClearance).normalize();
  }

  function fingertipSlope(finger: Finger, behindBlackKeys = false) {
    return finger === 1 ? 1.06 : behindBlackKeys ? 0.6 : 0.5 + 1.25 * (1 - outerPadRoll);
  }

  function locateKnuckle(digit: typeof digits[number]) {
    knucklePoint.copy(digit.upper.position);
    if (digit.finger === 5 && (octaveGrip > 0 || recessedOctaveGrip > 0)) {
      // Let the fifth metacarpal fan from the wrist as the hand opens.
      knucklePoint.sub(littlePalmPivot).applyQuaternion(littlePalmRotation).add(littlePalmPivot);
    }
    knucklePoint.sub(palm.position).applyQuaternion(gripTilt).add(palmPoint);
  }

  function targetDigit(digit: typeof digits[number], pose: HandFrame, blackThumbChord: boolean) {
    const { finger, upper } = digit;
    const angles = pose.joints[finger];
    const ringCrossing = pose.thumbCrossingFinger === 4;
    const [knuckle, , target] = pointsForPose('right', finger, angles);
    const active = pose.activeNotes.findIndex(note => note.finger === finger);
    pad.fromArray(target);
    let hover = 1;
    let whiteContact = 0;
    let blackContact = 0;
    const behindBlackKeys = blackThumbChord && active !== -1 && finger !== 1 &&
      (canUseRearWhiteContact(pose, active) || upperWhiteOctave && finger === 3);
    if (active !== -1) {
      const surface = pose.targets[active][1] - (pose.depths?.[active] ?? pose.depth) * TRAVEL;
      const [, height, depth] = handPointWorld(pose.position, pose.rotation, [mirror * target[0], target[1], target[2]]);
      const progress = Math.max(0, Math.min(1, (height - surface) / HOVER));
      hover = progress * progress * (3 - 2 * progress);
      // Keep a little room at the front of the slots between the black keys.
      // Other contacts keep the clearance used for ordinary white-key strikes.
      const key = keys.find(key => key.midiNote === pose.activeNotes[active].midiNote);
      if (key && !key.black) {
        whiteContact = 1 - hover;
        const other = pose.activeNotes.length === 2 ? pose.activeNotes[1 - active] : undefined;
        const inset = (pose.targets[active][0] - key.target[0]) * openWhiteSide(key.midiNote);
        const openRear = other && other.finger > finger && keys[other.midiNote - keys[0].midiNote]?.black &&
          pose.targets[active][2] < blackKeyFront && Math.abs(inset - OPEN_REAR_WHITE_INSET) < 1e-6;
        if (finger === 3 && (upperWhiteOctave || whiteOctaveWithInnerFifth)) {
          // An inset target gives the joint model room to span the octave.
          // Keep the fleshy pad far enough inside its own key.
          const offset = key.target[0] - pose.targets[active][0];
          guide.copy(right).applyQuaternion(forearmInverse);
          guide.x *= mirror;
          pad.addScaledVector(guide, offset * (upperWhiteOctave ? 0.35 : 1) * whiteContact);
        }
        if (finger === 1 && (angles.opposition ?? 0) > 0) {
          const across = guide.copy(right).applyQuaternion(forearmInverse);
          across.x *= mirror;
          const offset = pose.targets[active][0] - key.target[0];
          const limit = key.width / 2 - 0.004;
          let passingDepth = 0;
          for (const [index, note] of pose.activeNotes.entries()) {
            if (note.finger !== 1 && mirror * (pose.targets[index][0] - pose.targets[active][0]) > 0) {
              passingDepth = Math.max(passingDepth, pose.depths?.[index] ?? pose.depth);
            }
          }
          // As the next finger takes its key, roll the thumb away within
          // its own key's surface before lifting off.
          const thumbDepth = pose.depths?.[active] ?? pose.depth;
          const departing = passingDepth * Math.max(0, 1 - 3 * thumbDepth) ** 2;
          pad.addScaledVector(localTowardPlayer, -Math.min(0.005 * departing, Math.max(0, depth - whitePadDepth)) * whiteContact);
          // Land farther inside the white key after passing the ring finger.
          const clearance = ringCrossing ? 0.003 : -0.006 * passingDepth - 0.002 * departing;
          const shift = mirror * (0.007 * (angles.opposition ?? 0) + clearance);
          const keyOffset = Math.max(-limit, Math.min(limit, offset + shift));
          pad.addScaledVector(across, (keyOffset - offset) * whiteContact);
        }
        if (outerPadRoll && (finger === 1 || finger === 5)) {
          const offset = key.target[0] - pose.targets[active][0];
          // The planner permits the edge of a key. Leave room for the pad
          // across its width when the fingertip rolls outward on an octave.
          const across = guide.copy(right).applyQuaternion(forearmInverse);
          across.x *= mirror;
          // The little finger's pad rolls inward, so contact on the outer half
          // leaves room for the rest of the fingertip above the neighboring key.
          const edgeClearance = finger === 5 ? mirror * 0.0055 * octaveGrip : 0;
          pad.addScaledVector(across, (offset * outerPadRoll + edgeClearance) * whiteContact);
          // The front of the white key gives the spread fingertips room
          // to land before the neighboring black keys.
          pad.addScaledVector(localTowardPlayer, 0.012 * outerPadRoll * whiteContact);
        }
        const whiteDepth = behindBlackKeys ? betweenBlackKeysDepth : whitePadDepth;
        const rearAccess = finger === mixedWhiteFinger ? mixedWhiteGrip : 0;
        const contactDepth = whiteDepth + rearAccess * ((mixedDyad ? blackKeyFront + 0.0005 : -0.026) - whiteDepth);
        if (!openRear) pad.addScaledVector(localTowardPlayer, Math.max(0, contactDepth - depth) * whiteContact);
        if (rearAccess > 0) {
          guide.copy(right).applyQuaternion(forearmInverse);
          guide.x *= mirror;
          pad.addScaledVector(guide, 0.005 * openWhiteSide(key.midiNote) * rearAccess * whiteContact);
        }
      } else if (key?.black) {
        blackContact = 1 - hover;
        if (mixedDyad) {
          // Set both contacts for the same wrist position. The index lands
          // near the front of the raised key with room for the full pad.
          pad.addScaledVector(localTowardPlayer, Math.max(0, blackKeyFront - 0.009 - depth) * blackContact);
        }
      }
    }
    // Keep the fleshy model clear of adjacent keys. Only release the extra
    // clearance at contact, when the pad must follow the key's actual depth.
    pad.addScaledVector(lift, hover);
    if (finger === 1) {
      // Relax the thumb back toward the hand in its hanging pose. Fade this
      // out during approach so the same point still meets the key on contact.
      pad.x += hover * Math.min(0.009, Math.max(0, upper.position.x - target[0] - 0.022));
      pad.z += hover * Math.min(0.010, Math.max(0, knuckle[2] - target[2] - 0.024));
      // Retract the released thumb away from the finger playing next.
      const retreat = 0.030 * (pose.thumbReleaseClearance ?? 0);
      pad.x -= retreat;
      pad.addScaledVector(localTowardPlayer, retreat);
      const tuck = thumbTuck(angles.opposition ?? 0, hover);
      if (tuck > 0) {
        // Route a hovering thumb under the fingers on the player side of the
        // black keys. Fade this detour out as its pad reaches the white key.
        // Keep the wider detour around the ring finger until late in the approach.
        const detour = ringCrossing ? tuck / (0.30 + 0.70 * hover ** 0.28) : tuck;
        pad.x -= (ringCrossing ? 0.012 : 0.024) * detour;
        pad.addScaledVector(localTowardPlayer, (ringCrossing ? 0.085 : 0.034) * detour);
        const [, height] = handPointWorld(pose.position, pose.rotation, [mirror * pad.x, pad.y, pad.z]);
        const floor = ringCrossing ? 0.020 : 0.008;
        pad.addScaledVector(lift, -Math.min(0.032 * detour, Math.max(0, height - floor)) / palmClearance);
      }
    } else {
      // Retract and lower free fingertips slightly. The offset fades to zero
      // as each finger approaches the key, independently of the other fingers.
      pad.addScaledVector(localTowardPlayer, restPadRetraction * hover * (behindBlackKeys ? hover : 1));
      // Leave extra clearance as the palm carries a free finger past raised keys.
      const floatingDrop = active < 0 && pose.technique === 'held-travel' ? travellingPadDrop : restPadDrop;
      pad.addScaledVector(lift, -floatingDrop * hover * (behindBlackKeys ? hover : 1) / palmClearance);
    }
    if (active < 0) {
      // During a thumb pass the planning guides may send both resting
      // fingers across one another. Keep their pads over their own knuckles.
      const opposition = pose.joints[1].opposition ?? 0;
      if ((finger === 2 || finger === 3) && opposition > 0) {
        const travel = pad.x - upper.position.x;
        const limit = 0.003;
        const clearance = Math.min(1, opposition * 4);
        pad.x += (Math.max(-limit, Math.min(limit, travel)) - travel) * clearance;
      }
      // The three free fingers retain a rounded posture over a wide grip.
      if (finger > 1 && finger < 5) {
        pad.addScaledVector(localTowardPlayer, (0.006 + 0.003 * finger) * outerPadRoll);
      }
      // The crossing thumb keeps its planned path when the next note
      // enters the active set, so it does not snap off an idle wrist offset.
      if (finger !== 1 || opposition <= 0) pad.add(wristShift);
      if (postureDrop > 0 && (finger !== 1 || opposition <= 0)) {
        const [x, y, z] = handPointWorld(pose.position, pose.rotation, [mirror * pad.x, pad.y, pad.z]);
        let clearance = postureDrop;
        for (const key of keys) {
          const distance = Math.max(Math.abs(x - key.target[0]) - key.width / 2, Math.abs(z - key.z) - key.length / 2);
          if (distance >= 0.013) continue;
          const proximity = 1 - Math.max(0, (distance - 0.008) / 0.005);
          const gap = Math.max(0, y - key.target[1] - 0.007);
          const allowed = postureDrop - Math.max(0, postureDrop - gap) * proximity ** 2 * (3 - 2 * proximity);
          clearance = Math.min(clearance, allowed);
        }
        pad.addScaledVector(lift, -clearance / palmClearance);
      }
    }
    let freeFingerBend = 0;
    let freeFingerCenter = 0;
    let freeFingerCentering = 0;
    // Free fingers follow adjacent white-key chords. Ease the extra flexion
    // out as the finger approaches its own key.
    if (finger !== 1 && hover > 0 && (active < 0 || (pose.depths?.[active] ?? pose.depth) === 0) &&
        pose.activeNotes.length > 1 &&
        !pose.joints[1].opposition && outerPadRoll < 1 &&
        (!pose.technique || pose.technique === 'scale' || pose.technique === 'held') &&
        pose.activeNotes.every(note => !keys[note.midiNote - keys[0].midiNote]?.black)) {
      let follow = 0;
      let strongest = 0;
      let second = 0;
      let innerNeighbor = -1;
      let outerNeighbor = -1;
      for (const [index, note] of pose.activeNotes.entries()) {
        const distance = Math.abs(note.finger - finger);
        const proximity = distance === 1 ? 1 : distance === 2 ? 0.30 : 0;
        const coupling = note.finger === 1 ? 0.45 : Math.min(note.finger, finger) >= 3 ? 1 : 0.70;
        const depth = pose.depths?.[index] ?? pose.depth;
        const pressure = depth * depth * (3 - 2 * depth);
        second = Math.max(second, Math.min(strongest, pressure));
        strongest = Math.max(strongest, pressure);
        follow = Math.max(follow, proximity * coupling * pressure);
        if (note.finger === finger - 1 && depth > 0) innerNeighbor = index;
        if (note.finger === finger + 1 && depth > 0) outerNeighbor = index;
      }
      const motion = follow * second * hover * (1 - outerPadRoll);
      pad.addScaledVector(localTowardPlayer, 0.007 * motion);
      pad.addScaledVector(lift, 0.003 * motion / palmClearance);
      if (innerNeighbor >= 0 && outerNeighbor >= 0) {
        freeFingerCenter = (pose.targets[innerNeighbor][0] + pose.targets[outerNeighbor][0]) / 2;
        const innerDepth = pose.depths?.[innerNeighbor] ?? pose.depth;
        const outerDepth = pose.depths?.[outerNeighbor] ?? pose.depth;
        freeFingerCentering = Math.min(1, 1.6 * motion) * Math.min(innerDepth, outerDepth);
      }
      freeFingerBend = Math.min(1, 1.25 * motion * hover ** 2);
    }
    const pressure = active < 0 ? 0 : (1 - hover) * (pose.depths?.[active] ?? pose.depth);
    return { hover, whiteContact, blackContact, behindBlackKeys, knuckle, angles, pressure,
      freeFingerBend, freeFingerCenter, freeFingerCentering };
  }

  function usesThumbHinges(frame: HandFrame) {
    const note = frame.activeNotes.find(note => note.finger === 1);
    const opposing = (frame.joints[1].opposition ?? 0) > 0;
    if (!note || frame.activeNotes.length === 1) return true;
    return octaveGrip > 0 || recessedOctaveGrip > 0 ||
      (!keys[note.midiNote - keys[0].midiNote]?.black && opposing);
  }

  function poseThumb(frame: HandFrame, pressure: number, hover: number, whiteContact: number) {
    const distance = aim.copy(pad).sub(knucklePoint).length();
    const distanceSquared = distance * distance;
    const [a, b, c] = thumb.lengths;
    // In the spread grip most of the curl is near the tip. Let the
    // metacarpal open at the wrist while the MCP stays relatively straight.
    const mcpShare = thumbMcpShare - 0.35 * octaveGrip;
    if (distanceSquared + 1e-12 < thumbSpanSquared(thumb.lengths, maxThumbCurl, mcpShare) ||
        distance > a + b + c + 1e-8) return false;

    // Within one flexion plane, the end-to-end distance decreases as the
    // two thumb hinges curl. Invert the distance while preserving all links.
    let low = 0;
    let high = maxThumbCurl;
    for (let i = 0; i < 22; i++) {
      const curl = (low + high) / 2;
      if (thumbSpanSquared(thumb.lengths, curl, mcpShare) > distanceSquared) low = curl;
      else high = curl;
    }
    const curl = (low + high) / 2;
    const mcp = mcpShare * curl;
    const start = -Math.atan2(b * Math.sin(mcp) + c * Math.sin(curl), a + b * Math.cos(mcp) + c * Math.cos(curl));
    aim.divideScalar(distance);
    const opposition = Math.max(0, Math.min(1, frame.joints[1].opposition ?? 0));
    const tuck = thumbTuck(opposition, hover);
    // The CMC turns the flexion plane inward and under the palm as it opposes.
    thumbInward.copy(right).applyQuaternion(gripTilt)
      .addScaledVector(lift, -(0.80 + 0.65 * opposition) / palmClearance);
    thumbInward.addScaledVector(aim, -thumbInward.dot(aim));
    if (thumbInward.lengthSq() < 1e-8) {
      thumbInward.copy(localTowardPlayer).addScaledVector(aim, -localTowardPlayer.dot(aim));
    }
    // Turn the projected plane around the reach axis during the tuck.
    // Rotating after projection avoids flipping near a parallel direction.
    const contactRoll = frame.thumbCrossingFinger === 4 ? 0.25 * opposition * whiteContact : 0;
    thumbInward.normalize().applyAxisAngle(aim, -1.7 * tuck + contactRoll);

    function orient(angle: number, rotation: Quaternion, bind: Quaternion) {
      const cos = Math.cos(angle), sin = Math.sin(angle);
      thumbSegment.copy(aim).multiplyScalar(cos).addScaledVector(thumbInward, sin);
      thumbFacing.copy(thumbInward).multiplyScalar(cos).addScaledVector(aim, -sin);
      thumbBasis(thumbSegment, thumbFacing, rotation).multiply(bind);
    }
    orient(start, upperRotation, thumbBind[0]);
    firstJoint.copy(knucklePoint).addScaledVector(thumbSegment, a);
    orient(start + mcp, middleRotation, thumbBind[1]);
    secondJoint.copy(firstJoint).addScaledVector(thumbSegment, b);
    orient(start + curl, distalRotation, thumbBind[2]);
    place(thumb.upper, knucklePoint, upperRotation, palmPoint, palmRotation);
    place(thumb.middle, firstJoint, middleRotation, knucklePoint, upperRotation);
    place(thumb.distal, secondJoint, distalRotation, firstJoint, middleRotation);
    if (flex) {
      flex[4] = opposition;
      if (thumb.padCorrective !== undefined) flex[thumb.padCorrective] = pressure;
    }
    return true;
  }

  function poseDigit(digit: typeof digits[number], pose: HandFrame, blackThumbChord: boolean, commit = true) {
    const { finger, upper, middle, distal, lengths } = digit;
    const { hover, whiteContact, blackContact, behindBlackKeys, knuckle, angles, pressure,
      freeFingerBend, freeFingerCenter, freeFingerCentering } = targetDigit(digit, pose, blackThumbChord);
    locateKnuckle(digit);
    if (finger === mixedWhiteFinger && mixedWhiteGrip > 0 && whiteContact > 0) {
      // If reaching into the gap would straighten the finger completely,
      // bring its pad forward within the same white key.
      aim.copy(pad).sub(knucklePoint);
      const depth = aim.dot(localTowardPlayer);
      const comfortableReach = 0.985 * (lengths[0] + lengths[1] + lengths[2]);
      const remaining = comfortableReach ** 2 - aim.lengthSq() + depth ** 2;
      if (remaining > 0 && depth < 0) {
        const forward = Math.max(0, -depth - Math.sqrt(remaining));
        pad.addScaledVector(localTowardPlayer, Math.min(0.018, forward) * whiteContact);
      }
    }
    if (finger === 1 && usesThumbHinges(pose)) {
      // While preparing a crossover the hovering thumb can stay inside its
      // reach without pulling the wrist away from the finger still playing.
      if ((angles.opposition ?? 0) > 0 && hover > 0) {
        pad.sub(knucklePoint).clampLength(
          Math.sqrt(thumbSpanSquared(thumb.lengths, maxThumbCurl)),
          Math.sqrt(thumbSpanSquared(thumb.lengths, comfortableThumbCurl * hover)),
        ).add(knucklePoint);
      }
      if (poseThumb(pose, pressure, hover, whiteContact)) return 0;
    }
    aim.copy(pad).sub(knucklePoint);
    const reach = aim.length();
    aim.multiplyScalar(1 / Math.max(reach, 1e-8));
    if (reach < 1e-8) aim.copy(digit.upperAxis);

    guide.copy(up);
    if (finger === 1) guide.multiplyScalar(0.035).add(thumbKnuckle.fromArray(knuckle).sub(upper.position));
    normal.copy(guide).addScaledVector(aim, -guide.dot(aim));
    if (normal.lengthSq() < 1e-8) normal.copy(right).addScaledVector(aim, -right.dot(aim));
    normal.normalize();

    let [first, second, end] = lengths;
    // Couple the two distal links while retaining the previous planner's overall curl.
    const restCurl = finger === 1 ? 0 : 0.13 * hover;
    const bend = Math.max(0.12, Math.min(1.12, 0.32 + restCurl + 0.52 * (angles.distal - angles.proximal)));
    let remaining = Math.hypot(second + end * Math.cos(bend), end * Math.sin(bend));
    if (reach > first + remaining) {
      if (finger === 1) {
        // Absorb extra reach into the metacarpal under the palm. Extending
        // the two exposed phalanges makes the thumb visibly too long.
        first = reach - remaining;
      } else {
        const extension = reach / (first + remaining);
        first *= extension;
        second *= extension;
        end *= extension;
        remaining *= extension;
      }
    }
    // Unusually folded thumb poses can bring the pad inside the nominal reach.
    first = Math.max(remaining - reach, Math.min(remaining + reach, first));
    const along = projection(Math.max(reach, 1e-8), first, remaining);
    const height = Math.sqrt(Math.max(0, first * first - along * along));
    firstJoint.copy(knucklePoint).addScaledVector(aim, along).addScaledVector(normal, height);

    // Keep the thumb knuckle clear of the adjacent raised white key.
    if (finger === 1) firstJoint.addScaledVector(lift, 0.22 * whiteContact);
    lowerAim.copy(pad).sub(firstJoint).normalize();
    middleAim.crossVectors(aim, normal).cross(lowerAim).normalize();
    const middleAlong = projection(remaining, second, end);
    const middleHeight = Math.sqrt(Math.max(0, second * second - middleAlong * middleAlong));
    secondJoint.copy(firstJoint).addScaledVector(lowerAim, middleAlong).addScaledVector(middleAim, middleHeight);
    distalAim.copy(pad).sub(secondJoint).normalize();
    // As the key travels below its neighbors, bring the pad down with the
    // last segment closer to the direction of the key instead of sideways.
    if (whiteContact > 0) {
      contactDirection(finger, fingertipSlope(finger, behindBlackKeys));
      const alignment = finger === 1 ? 0.78 + 0.22 * outerPadRoll : behindBlackKeys ? 1 : 0.7 + 0.3 * outerPadRoll;
      distalAim.lerp(padDirection, alignment * whiteContact).normalize();
    }
    if (finger !== 1 && !blackThumbChord && blackContact > 0) {
      contactDirection(finger, fingertipSlope(finger));
      distalAim.lerp(padDirection, 0.55 * blackContact * (1 - outerPadRoll)).normalize();
    }
    if (finger !== 1 && hover > 0) {
      padDirection.copy(localTowardPlayer).negate().addScaledVector(lift, -1.6 / palmClearance).normalize();
      distalAim.lerp(padDirection, 0.38 * hover).normalize();
    }

    // Keep each outer fingertip on its key and turn it toward the reach axis
    // when its preferred orientation would overextend the two proximal links.
    const fixedGrip = Math.max(
      finger === 1 || finger === 5 ? Math.min(1, 3 * octaveGrip) : 0,
      hover < 1 ? recessedOctaveGrip : 0,
    );
    if (fixedGrip > 0) {
      aim.copy(pad).sub(knucklePoint);
      const radius = aim.length();
      if (radius > 1e-8) {
        aim.divideScalar(radius);
        const maxSpan = (lengths[0] + lengths[1]) * (finger === 1 ? 0.994 : 0.977);
        const cosine = Math.min(1, projection(radius, lengths[2], maxSpan) / lengths[2]);
        const current = distalAim.dot(aim);
        if (current < cosine) {
          guide.copy(lift).negate().addScaledVector(aim, lift.dot(aim)).normalize();
          guide.multiplyScalar(Math.sqrt(1 - cosine ** 2)).addScaledVector(aim, cosine);
          distalAim.lerp(guide, fixedGrip).normalize();
        }
      }
    }
    // Use the actual pad length. Extensions move the distal joint, keeping the
    // skin and nail aligned with their real contact node even at full reach.
    secondJoint.copy(pad).addScaledVector(distalAim, -lengths[2]);
    if (finger !== 1) preserveFingerBend(pressBendTangent + (restBendTangent - pressBendTangent) * hover);
    // Orienting the fingertip changes the span from the knuckle to the DIP.
    // Re-solve the first two links using their authored lengths at contact.
    aim.copy(secondJoint).sub(knucklePoint);
    const span = aim.length();
    if (hover < 1 && (!blackThumbChord || fixedGrip > 0) &&
        span > Math.abs(lengths[0] - lengths[1]) && span < lengths[0] + lengths[1]) {
      aim.divideScalar(span);
      guide.copy(firstJoint).sub(knucklePoint);
      if (finger === 1 && fixedGrip > 0) guide.lerp(lift, fixedGrip);
      normal.copy(guide).addScaledVector(aim, -guide.dot(aim)).normalize();
      const distance = projection(span, lengths[0], lengths[1]);
      const rise = Math.sqrt(Math.max(0, lengths[0] ** 2 - distance ** 2));
      guide.copy(knucklePoint).addScaledVector(aim, distance).addScaledVector(normal, rise);
      firstJoint.lerp(guide, Math.max(fixedGrip, 1 - hover));
      if (finger !== 1) preserveFingerBend(pressBendTangent + (restBendTangent - pressBendTangent) * hover);
    }
    if (finger === mixedWhiteFinger && mixedWhiteGrip > 0 && whiteContact > 0) {
      aim.copy(pad).sub(knucklePoint);
      const [a, b, c] = lengths;
      const spanSquared = aim.lengthSq();
      const pipShare = 0.62;
      const maxFlex = 2.45;
      if (spanSquared >= thumbSpanSquared(lengths, maxFlex, pipShare) && spanSquared <= (a + b + c) ** 2) {
        let low = 0, high = maxFlex;
        for (let i = 0; i < 20; i++) {
          const curl = (low + high) / 2;
          if (thumbSpanSquared(lengths, curl, pipShare) > spanSquared) low = curl;
          else high = curl;
        }
        const curl = (low + high) / 2;
        const pip = pipShare * curl;
        const start = -Math.atan2(b * Math.sin(pip) + c * Math.sin(curl), a + b * Math.cos(pip) + c * Math.cos(curl));
        aim.normalize();
        normal.copy(lift).negate().addScaledVector(aim, lift.dot(aim)).normalize();
        const weight = whiteContact;
        guide.copy(knucklePoint).addScaledVector(aim, a * Math.cos(start)).addScaledVector(normal, a * Math.sin(start));
        firstJoint.lerp(guide, weight);
        guide.addScaledVector(aim, b * Math.cos(start + pip)).addScaledVector(normal, b * Math.sin(start + pip));
        secondJoint.lerp(guide, weight);
        distalAim.copy(pad).sub(secondJoint).normalize();
      }
    }
    if (freeFingerBend > 0) {
      // Fold the free finger at the joints, preserving each link's length.
      // Shortening the pad target alone makes the proximal joint rise.
      normal.copy(lift).divideScalar(palmClearance);
      aim.copy(pad).sub(knucklePoint);
      aim.addScaledVector(normal, -aim.dot(normal)).normalize();
      upperAim.copy(firstJoint).sub(knucklePoint);
      middleAim.copy(secondJoint).sub(firstJoint);
      const upperLength = MathUtils.lerp(upperAim.length(), lengths[0], freeFingerBend);
      const middleLength = MathUtils.lerp(middleAim.length(), lengths[1], freeFingerBend);
      upperAim.normalize();
      middleAim.normalize();
      const upperPitch = 0.31 + 0.06 * freeFingerCentering;
      const middlePitch = 1.08 + 0.10 * freeFingerCentering;
      const distalPitch = 1.62 + 0.06 * freeFingerCentering;
      guide.copy(aim).multiplyScalar(Math.cos(upperPitch)).addScaledVector(normal, Math.sin(upperPitch));
      upperAim.lerp(guide, freeFingerBend).normalize();
      firstJoint.copy(knucklePoint).addScaledVector(upperAim, upperLength);
      guide.copy(aim).multiplyScalar(Math.cos(middlePitch)).addScaledVector(normal, -Math.sin(middlePitch));
      middleAim.lerp(guide, freeFingerBend).normalize();
      secondJoint.copy(firstJoint).addScaledVector(middleAim, middleLength);
      guide.copy(aim).multiplyScalar(Math.cos(distalPitch)).addScaledVector(normal, -Math.sin(distalPitch));
      distalAim.lerp(guide, freeFingerBend).normalize();
      if (freeFingerCentering > 0) {
        // Center the solved fingertip in the opening between its neighbors.
        // Turning the whole bent chain about vertical preserves its curl.
        pad.copy(secondJoint).addScaledVector(distalAim, lengths[2]);
        const [x] = handPointWorld(pose.position, pose.rotation, [mirror * pad.x, pad.y, pad.z]);
        const shift = MathUtils.clamp(freeFingerCenter - x, -0.012, 0.012) * freeFingerCentering;
        aim.copy(pad).sub(knucklePoint);
        aim.addScaledVector(normal, -aim.dot(normal));
        guide.copy(right).applyQuaternion(forearmInverse);
        guide.x *= mirror;
        guide.multiplyScalar(shift).add(aim).normalize();
        gripRotation.setFromUnitVectors(aim.normalize(), guide);
        firstJoint.sub(knucklePoint).applyQuaternion(gripRotation).add(knucklePoint);
        secondJoint.sub(knucklePoint).applyQuaternion(gripRotation).add(knucklePoint);
        distalAim.applyQuaternion(gripRotation);
      }
    }
    const playing = pose.activeNotes.some(note => note.finger === finger);
    const pitchLimit = pressPitchLimit(pose, finger);
    const excess = finger !== 1 && playing ? limitPressPitch(lengths, pitchLimit) : 0;
    if (!commit) return excess;
    if (finger !== 1) {
      digit.chain[0].copy(knucklePoint);
      digit.chain[1].copy(firstJoint);
      digit.chain[2].copy(secondJoint);
      digit.chain[3].copy(secondJoint).addScaledVector(distalAim, lengths[2]);
      digit.playing = playing;
      digit.splayCorrection = 0;
    }
    middleAim.copy(secondJoint).sub(firstJoint).normalize();
    if (flex && finger === 1) flex[4] = Math.min(1, Math.max(0, angles.opposition ?? 0));
    if (flex && finger !== 1) {
      const axis = aim.copy(firstJoint).sub(knucklePoint).normalize();
      flex[finger - 2] = Math.min(1, axis.angleTo(middleAim) / (Math.PI / 2));
    }
    if (flex && digit.padCorrective !== undefined) flex[digit.padCorrective] = pressure;
    upperRotation.setFromUnitVectors(digit.upperAxis, aim.copy(firstJoint).sub(knucklePoint).normalize()).multiply(upper.rotation);
    middleRotation.setFromUnitVectors(digit.middleAxis, middleAim).multiply(middle.rotation);
    distalRotation.setFromUnitVectors(digit.padAxis, distalAim).multiply(distal.rotation);
    place(upper, knucklePoint, upperRotation, palmPoint, palmRotation);
    place(middle, firstJoint, middleRotation, knucklePoint, upperRotation);
    place(distal, secondJoint, distalRotation, firstJoint, middleRotation);
    return 0;
  }

  function pressPitchLimit(frame: HandFrame, finger: Finger) {
    // A raised inner contact can leave the nearby white key below the
    // little finger's knuckle. Spread the curl toward its tip.
    if (finger === 5 && isMixedLittleDyad(frame.activeNotes)) return maxMixedOuterPressPitch;
    return MAX_FINGER_PRESS_PITCH;
  }

  function limitPressPitch(lengths: number[], pitchLimit: number) {
    const preferred = Math.min(maxPressPitch, pitchLimit);
    const mixedOuter = pitchLimit === maxMixedOuterPressPitch;
    curlUp.copy(lift).divideScalar(palmClearance);
    curlStart.copy(firstJoint).sub(knucklePoint);
    const pitch = Math.asin(MathUtils.clamp(-curlStart.dot(curlUp) / Math.max(curlStart.length(), 1e-8), -1, 1));
    curlMiddle.copy(secondJoint).sub(firstJoint);
    const jointExcess = mixedOuter ? Math.max(0, curlStart.angleTo(curlMiddle) - maxMixedOuterJointBend,
      curlMiddle.angleTo(distalAim) - maxMixedOuterJointBend) : 0;
    const excess = Math.max(0, pitch - pitchLimit, jointExcess);
    if (pitch <= preferred && excess === 0) return 0;
    // Keep the pad on its key. Try a shallower proximal phalanx first and
    // solve the other two links in the same flexion plane at their bind lengths.
    curlForward.copy(pad).sub(knucklePoint);
    curlForward.addScaledVector(curlUp, -curlForward.dot(curlUp)).normalize();
    if (curlForward.lengthSq() < 1e-8) return excess;
    const [a, b, c] = lengths;
    const highest = mixedOuter && excess > 0 ? Math.max(pitch, pitchLimit + 1e-6) : pitch;
    for (let angle = preferred; angle < highest - 1e-7; angle += Math.PI / 90) {
      curlStart.copy(curlForward).multiplyScalar(Math.cos(angle)).addScaledVector(curlUp, -Math.sin(angle));
      curlFirst.copy(knucklePoint).addScaledVector(curlStart, a);
      curlEnd.copy(pad).sub(curlFirst);
      const span = curlEnd.length();
      if (span <= Math.abs(b - c) || span >= b + c) continue;
      curlEnd.divideScalar(span);
      curlMiddle.copy(curlUp).addScaledVector(curlEnd, -curlUp.dot(curlEnd)).normalize();
      const along = projection(span, b, c);
      curlSecond.copy(curlFirst).addScaledVector(curlEnd, along)
        .addScaledVector(curlMiddle, Math.sqrt(Math.max(0, b * b - along * along)));
      curlMiddle.copy(curlSecond).sub(curlFirst);
      curlEnd.copy(pad).sub(curlSecond);
      if (curlStart.dot(curlMiddle) <= 0 || curlMiddle.dot(curlEnd) <= 0) continue;
      if (mixedOuter && (curlStart.angleTo(curlMiddle) > maxMixedOuterJointBend ||
          curlMiddle.angleTo(curlEnd) > maxMixedOuterJointBend)) continue;
      if (curlMiddle.dot(curlUp) / b > curlStart.dot(curlUp) || curlEnd.dot(curlUp) / c > curlMiddle.dot(curlUp) / b) continue;
      firstJoint.copy(curlFirst);
      secondJoint.copy(curlSecond);
      distalAim.copy(curlEnd).normalize();
      return Math.max(0, angle - pitchLimit);
    }
    return excess;
  }

  function fitPalmForPress(frame: HandFrame, blackThumbChord: boolean) {
    const active = frame.activeNotes.filter(note => note.finger !== 1);
    const score = () => active.reduce((worst, note) =>
      Math.max(worst, poseDigit(digits[note.finger - 1], frame, blackThumbChord, false)), 0);
    let best = score();
    if (best < 1e-7 || (frame.joints[1].opposition ?? 0) > 0) return;
    originalPalm.copy(palmPoint);
    originalWristShift.copy(wristShift);
    let accepted = 0, acceptedRetreat = 0;
    // Lower the shared knuckles if the current palm requires a steep first
    // phalanx, retaining the original keyboard contacts on each trial.
    for (const drop of [0, 0.004, 0.008, 0.012, 0.016, 0.020, 0.024]) {
      for (const retreat of [0.004, 0.008, 0.012, 0.016, 0.020, 0.024, 0]) {
        if (drop === 0 && retreat === 0) continue;
        palmPoint.copy(originalPalm).addScaledVector(lift, -drop / palmClearance).addScaledVector(localTowardPlayer, retreat);
        wristShift.copy(originalWristShift).addScaledVector(lift, -drop / palmClearance).addScaledVector(localTowardPlayer, retreat);
        const candidate = score();
        if (candidate < best) {
          best = candidate;
          accepted = drop;
          acceptedRetreat = retreat;
        }
        if (best < 1e-7) break;
      }
      if (best < 1e-7) break;
    }
    palmPoint.copy(originalPalm).addScaledVector(lift, -accepted / palmClearance).addScaledVector(localTowardPlayer, acceptedRetreat);
    wristShift.copy(originalWristShift).addScaledVector(lift, -accepted / palmClearance).addScaledVector(localTowardPlayer, acceptedRetreat);
  }

  function keepFingerOrder() {
    // Solve in the keyboard plane, with positive lateral coordinates toward
    // the little finger on either hand. The opposing thumb is independent.
    orderOutward.copy(right).multiplyScalar(mirror).applyQuaternion(forearmInverse);
    orderOutward.x *= mirror;
    orderForward.copy(localTowardPlayer).negate();
    orderAxis.crossVectors(orderForward, orderOutward);
    const gap = 0.003;
    const maxSplay = 0.65;
    for (let pass = 0; pass < 12; pass++) {
      let adjusted = false;
      for (let i = 0; i < orderedDigits.length - 1; i++) {
        const inner = orderedDigits[i], outer = orderedDigits[i + 1];
        if (inner.playing && outer.playing) continue;
        for (let joint = 1; joint < inner.chain.length; joint++) {
          const a = inner.chain[joint], b = outer.chain[joint];
          const overlap = gap - (b.dot(orderOutward) - a.dot(orderOutward));
          if (overlap < 0.0001) continue;
          const innerReach = lateralLeverage(inner, a);
          const outerReach = lateralLeverage(outer, b);
          const leverage = innerReach ** 2 + outerReach ** 2;
          if (leverage < 1e-8) continue;
          adjusted = turn(inner, -overlap * innerReach / leverage) || adjusted;
          adjusted = turn(outer, overlap * outerReach / leverage) || adjusted;
        }
      }
      if (!adjusted) break;
    }
    // The correction is a rotation of the whole free chain around its MCP.
    // Its joint angles and link lengths are preserved, as are all key contacts.
    orderAxis.applyQuaternion(inverse.copy(palmRotation).invert());
    for (const digit of orderedDigits) {
      if (digit.splayCorrection !== 0) {
        digit.upper.bone.quaternion.premultiply(orderRotation.setFromAxisAngle(orderAxis, digit.splayCorrection));
      }
    }

    function lateralLeverage(digit: typeof digits[number], point: Vector3) {
      return digit.playing ? 0 : Math.max(0, point.dot(orderForward) - digit.chain[0].dot(orderForward));
    }

    function turn(digit: typeof digits[number], angle: number) {
      const next = MathUtils.clamp(digit.splayCorrection + angle, -maxSplay, maxSplay);
      if (Math.abs(next - digit.splayCorrection) < 1e-5) return false;
      orderRotation.setFromAxisAngle(orderAxis, next - digit.splayCorrection);
      digit.splayCorrection = next;
      for (let i = 1; i < digit.chain.length; i++) {
        digit.chain[i].sub(digit.chain[0]).applyQuaternion(orderRotation).add(digit.chain[0]);
      }
      return true;
    }
  }

  return {
    root,
    contacts: Object.fromEntries(digits.map(digit => [digit.finger, digit.contact])) as Record<Finger, Object3D>,
    pose(frame: HandFrame, elbowFromWrist: Vector3, groupRotation: Quaternion) {
      forearmInverse.copy(groupRotation).invert();
      lift.copy(up).applyQuaternion(forearmInverse).multiplyScalar(palmClearance);
      localTowardPlayer.copy(towardPlayer).applyQuaternion(forearmInverse);
      elbowDirection.copy(elbowFromWrist).applyQuaternion(forearmInverse).normalize();
      lift.x *= mirror;
      localTowardPlayer.x *= mirror;
      elbowDirection.x *= mirror;
      let palmDrop = 0;
      let blackKeyApproach = 0;
      let gripApproach = 0;
      let fingerApproach = 0;
      let thumbApproach = 0;
      frame.activeNotes.forEach((note, index) => {
        const tip = pointsForPose(side, note.finger, frame.joints[note.finger])[2];
        const [, height] = handPointWorld(frame.position, frame.rotation, tip);
        const surface = frame.targets[index][1] - (frame.depths?.[index] ?? frame.depth) * TRAVEL;
        const proximity = 1 - Math.min(1, Math.max(0, (height - surface) / HOVER));
        const approach = proximity ** 2 * (3 - 2 * proximity);
        gripApproach = Math.max(gripApproach, approach);
        if (note.finger === 1) thumbApproach = Math.max(thumbApproach, approach);
        else fingerApproach = Math.max(fingerApproach, approach);
        palmDrop = Math.max(palmDrop, whiteKeyPalmDrop * approach);
        if (keys[note.midiNote - keys[0].midiNote]?.black) {
          blackKeyApproach = Math.max(blackKeyApproach, approach);
        }
      });
      palmDrop *= 1 - blackKeyApproach * (1 - blackKeyPalmDrop / whiteKeyPalmDrop);
      // Lower the rig before solving its fingers against the original contact points.
      palmPoint.copy(palm.position).addScaledVector(lift, 1 + (wristRise - palmDrop) / palmClearance);
      const blackThumb = frame.activeNotes.findIndex(note =>
        note.finger === 1 && keys[note.midiNote - keys[0].midiNote]?.black);
      const octaveContacts = frame.heldContacts ?? (frame.activeNotes.length === 3
        ? frame.activeNotes.map((note, index) => ({ ...note, target: frame.targets[index] })) : []);
      const octaveThumb = octaveContacts.find(contact => contact.finger === 1);
      const octaveMiddle = octaveContacts.find(contact => contact.finger === 3);
      const octaveLittle = octaveContacts.find(contact => contact.finger === 5);
      upperWhiteOctave = octaveContacts.length === 3 && !!octaveThumb && !!octaveMiddle && !!octaveLittle &&
        (octaveMiddle.midiNote - octaveThumb.midiNote) * mirror === 9 &&
        (octaveLittle.midiNote - octaveThumb.midiNote) * mirror === 12 &&
        !!keys[octaveThumb.midiNote - keys[0].midiNote]?.black &&
        !!keys[octaveLittle.midiNote - keys[0].midiNote]?.black &&
        !keys[octaveMiddle.midiNote - keys[0].midiNote]?.black && octaveMiddle.target[2] < blackKeyFront;
      whiteOctaveWithInnerFifth = octaveContacts.length === 3 && !!octaveThumb && !!octaveMiddle && !!octaveLittle &&
        (octaveMiddle.midiNote - octaveThumb.midiNote) * mirror === 7 &&
        (octaveLittle.midiNote - octaveThumb.midiNote) * mirror === 12 &&
        octaveContacts.every(contact => !keys[contact.midiNote - keys[0].midiNote]?.black);
      // Fixed-palm held passages keep all the planned contacts available even
      // while a finger is waiting or lifting. Preserve their shared grip.
      const heldRecessedOctave = frame.heldContacts && isRecessedOctave(frame.heldContacts);
      const blackThumbChord = upperWhiteOctave || !!heldRecessedOctave || (blackThumb !== -1 && frame.activeNotes.some((_, index) =>
        index !== blackThumb && canUseRearWhiteContact(frame, index)));
      if (blackThumbChord) {
        // Give the other fingers room to descend into the slot, easing in on approach.
        palmPoint.addScaledVector(localTowardPlayer, 0.012 * (heldRecessedOctave || upperWhiteOctave ? gripApproach : thumbApproach));
      }
      // Treat a contacting finger as two links reaching the distal joint.
      // A single wrist displacement is shared by every note of the chord.
      wristShift.set(0, 0, 0);
      let lowKey = Infinity, highKey = -Infinity;
      for (const note of frame.activeNotes) {
        lowKey = Math.min(lowKey, note.midiNote);
        highKey = Math.max(highKey, note.midiNote);
      }
      recessedOctaveGrip = heldRecessedOctave || upperWhiteOctave ? gripApproach : 0;
      let rearCompactGrip = 0;
      if (blackThumb !== -1 && blackThumbChord && frame.activeNotes.length === 3 && highKey - lowKey === 8) {
        const thumbNote = frame.activeNotes[blackThumb];
        const index = frame.activeNotes.findIndex(note => note.finger === 2);
        if (index !== -1 && canUseRearWhiteContact(frame, index) &&
            Math.abs(frame.activeNotes[index].midiNote - thumbNote.midiNote) === 3 &&
            frame.activeNotes.some(note => note.finger === 5 &&
              Math.abs(note.midiNote - thumbNote.midiNote) === 8) &&
            frame.activeNotes.every(note => note.time === thumbNote.time && note.duration === thumbNote.duration)) {
          rearCompactGrip = gripApproach;
        }
      }
      if (!heldRecessedOctave && blackThumb !== -1 && frame.activeNotes.length === 3 && highKey - lowKey === 12) {
        const thumbNote = frame.activeNotes[blackThumb];
        if (frame.activeNotes.every(note => note.time === thumbNote.time && note.duration === thumbNote.duration) &&
            isRecessedOctave(frame.activeNotes.map((note, index) => ({ ...note, target: frame.targets[index] })))) {
          recessedOctaveGrip = gripApproach;
        }
      }
      outerPadRoll = blackThumbChord ? 0 : gripApproach * Math.min(1, Math.max(0, (highKey - lowKey - 8) / 4));
      mixedWhiteFinger = undefined;
      mixedDyad = false;
      if (frame.activeNotes.length === 2) {
        const black = frame.activeNotes.find(note => note.finger === 2 && keys[note.midiNote - keys[0].midiNote]?.black);
        const white = frame.activeNotes.findIndex(note => note.finger === 4);
        if (black && white >= 0 && canUseRearWhiteContact(frame, white)) {
          const note = frame.activeNotes[white];
          if ((note.midiNote - black.midiNote) * mirror === 4 && openWhiteSide(note.midiNote) === 0 &&
              note.time === black.time && note.duration === black.duration) {
            mixedWhiteFinger = note.finger;
            mixedDyad = true;
          }
        }
      }
      if (!blackThumbChord && frame.activeNotes.length === 3 && highKey - lowKey <= 8 &&
          frame.activeNotes.every(note => note.finger !== 1)) {
        const raised = frame.activeNotes.filter(note => keys[note.midiNote - keys[0].midiNote]?.black);
        const black = raised[0];
        // A white finger between the raised key and the other white key can
        // land deeper on the open side of its key without entering a slot.
        if (raised.length === 1 && frame.activeNotes.every(note => note.time === black.time && note.duration === black.duration)) {
          mixedWhiteFinger = frame.activeNotes.find((note, index) => {
            const openSide = openWhiteSide(note.midiNote);
            return note.finger > 1 && canUseRearWhiteContact(frame, index) &&
              (note.midiNote - black.midiNote) * openSide >= 3 &&
              frame.activeNotes.some((other, otherIndex) =>
                (other.midiNote - note.midiNote) * openSide >= 3 && frame.targets[otherIndex][2] >= -0.030);
          })?.finger;
        }
      }
      mixedWhiteGrip = mixedWhiteFinger === undefined ? 0 : blackKeyApproach;
      // Lower the hand as the fingertips arrive so the proximal phalanges
      // can remain closer to the palm plane while the outer joints curl.
      postureDrop = blackThumbChord ? 0
        : (0.019 - 0.007 * blackKeyApproach) * fingerApproach * (1 - outerPadRoll);
      palmPoint.addScaledVector(lift, -postureDrop / palmClearance);
      octaveGrip = frame.activeNotes.length === 2 && highKey - lowKey === 12 &&
        frame.activeNotes.every(note => note.finger === 1 || note.finger === 5)
        ? outerPadRoll : 0;
      const blackOctaveGrip = keys[lowKey - keys[0].midiNote]?.black ? octaveGrip : 0;
      if (flex && spreadCorrective !== undefined) {
        // The web follows the splayed fingers through preparation and release.
        const thumbOpening = Math.min(1, Math.max(0, (frame.joints[1].spread - 0.68) / 0.20));
        const littleOpening = Math.min(1, Math.max(0, (-frame.joints[5].spread - 0.34) / 0.38));
        flex[spreadCorrective] = Math.max(outerPadRoll, thumbOpening * littleOpening);
      }
      if (flex && relaxedPalm !== undefined) {
        // A single strike does not change palm volume. Ease off the taper
        // only as the hand opens into a wide span.
        flex[relaxedPalm] = 1 - Math.max(outerPadRoll, recessedOctaveGrip);
      }
      const pitch = 14 - 19 * outerPadRoll - 10 * (octaveGrip + rearCompactGrip) - 24 * recessedOctaveGrip;
      gripTilt.setFromAxisAngle(right, pitch * Math.PI / 180);
      // Turn into the span and roll toward the little finger before solving
      // either fingertip, so the little finger can retain some flexion.
      // Swing the index side nearer the raised key while creating room on
      // the ring-finger side for the lower white key.
      const dyadTurn = mixedDyad ? 0.28 * mixedWhiteGrip : 0;
      gripTilt.premultiply(gripRotation.setFromAxisAngle(up, -0.20 * octaveGrip - dyadTurn));
      gripTilt.premultiply(gripRotation.setFromAxisAngle(towardPlayer, 0.12 * octaveGrip - 0.06 * recessedOctaveGrip));
      littlePalmRotation.setFromAxisAngle(up, -0.50 * octaveGrip - 0.25 * recessedOctaveGrip);
      palmRotation.copy(gripTilt).multiply(palm.rotation);
      if (!blackThumbChord && frame.activeNotes.length) {
        for (const note of frame.activeNotes) {
          const digit = digits[note.finger - 1];
          digit.reachHover = targetDigit(digit, frame, false).hover;
          digit.reachTarget.copy(pad);
        }
        const passes = outerPadRoll > 0 ? 8 : 1;
        const load = (frame.joints[1].opposition ?? 0) > 0
          ? Math.max(1, frame.activeNotes.reduce((sum, note) => sum + 1 - digits[note.finger - 1].reachHover, 0))
          : frame.activeNotes.length;
        for (let pass = 0; pass < passes; pass++) {
          step.set(0, 0, 0);
          for (const note of frame.activeNotes) {
            const digit = digits[note.finger - 1];
            const hover = digit.reachHover;
            pad.copy(digit.reachTarget);
            locateKnuckle(digit);
            knucklePoint.add(wristShift);
            const [a, b, c] = digit.lengths;
            const descent = (1 - hover) * (1 - blackKeyApproach) * 0.009;
            if (pass === 0) knucklePoint.addScaledVector(lift, -descent / palmClearance);
            contactDirection(note.finger, fingertipSlope(note.finger));
            aim.copy(pad).addScaledVector(padDirection, -c).sub(knucklePoint);
            const vertical = aim.dot(lift) / palmClearance;
            aim.addScaledVector(lift, -vertical / palmClearance);
            const horizontal = aim.length();
            const usable = Math.sqrt(Math.max(0, (0.965 * (a + b)) ** 2 - vertical ** 2));
            if (pass === 0) step.addScaledVector(lift, -descent / palmClearance);
            if (horizontal > usable) step.addScaledVector(aim, (1 - hover) * (1 - usable / horizontal));
          }
          wristShift.addScaledVector(step, 1 / load).clampLength(0, 0.048 - 0.018 * blackKeyApproach);
        }
        wristShift.x -= 0.001 * octaveGrip;
        palmPoint.add(wristShift);
      }
      if (blackOctaveGrip > 0) {
        // Keep the thumb's inner edge clear of the neighboring raised key.
        step.copy(lift).multiplyScalar(0.008 * blackOctaveGrip / palmClearance);
        step.x -= 0.006 * blackOctaveGrip;
        palmPoint.add(step);
        wristShift.add(step);
      }
      if (recessedOctaveGrip > 0) {
        // Bring the palm over the white key behind the black keys. The
        // contacts stay on the planner's surfaces as the wrist approaches.
        wristShift.set(-0.008, -0.012, -0.035).multiplyScalar(recessedOctaveGrip);
        palmPoint.add(wristShift);
      }
      if (rearCompactGrip > 0) {
        wristShift.set(-0.006, -0.023, -0.033).multiplyScalar(rearCompactGrip);
        palmPoint.add(wristShift);
      }
      if (mixedWhiteGrip > 0) {
        // For the dyad the ring finger can stay in front of both neighboring
        // black keys. Let the shared wrist follow the stroke so the ring
        // finger can flex its outer joints with a shallower proximal link.
        const depth = mixedDyad ? frame.depth : 0;
        step.copy(localTowardPlayer).multiplyScalar(mixedDyad ? 0.017 + 0.004 * depth : 0.014)
          .addScaledVector(lift, (mixedDyad ? -0.010 - 0.013 * depth : -0.008) / palmClearance)
          .multiplyScalar(mixedWhiteGrip);
        palmPoint.add(step);
        wristShift.add(step);
      }
      if (frame.thumbLandingClearance) {
        // Lift the shared wrist before solving the digits. The thumb passes
        // beneath the ring finger while their pads still reach their own keys.
        step.copy(lift).multiplyScalar(0.006 * frame.thumbLandingClearance / palmClearance);
        palmPoint.add(step);
        wristShift.add(step);
      }
      if (frame.activeNotes.some(note => note.finger === 1) && usesThumbHinges(frame)) {
        const { blackContact } = targetDigit(digits[0], frame, blackThumbChord);
        if (blackContact > 0 && frame.activeNotes.length === 1 && !blackThumbChord) {
          // A raised key brings the pad closer to the thumb base.
          step.copy(lift).multiplyScalar(-0.009 * blackContact / palmClearance);
          palmPoint.add(step);
          wristShift.add(step);
        }
        locateKnuckle(digits[0]);
        aim.copy(pad).sub(knucklePoint);
        const distance = aim.length();
        const relaxedReach = Math.sqrt(thumbSpanSquared(thumb.lengths, comfortableThumbCurl, thumbMcpShare - 0.35 * octaveGrip));
        const isolated = frame.activeNotes.length === 1 && !blackThumbChord && !(frame.joints[1].opposition ?? 0);
        if (distance > relaxedReach) {
          // Bring the wrist within the thumb's reach. In an overlap, limit
          // the shared translation so the outgoing finger can keep its key.
          const vertical = aim.dot(lift) / palmClearance;
          step.copy(aim).addScaledVector(lift, -vertical / palmClearance);
          const horizontal = step.length();
          if (isolated && horizontal > 1e-8 && Math.abs(vertical) < relaxedReach) {
            const available = Math.sqrt(relaxedReach * relaxedReach - vertical * vertical);
            step.multiplyScalar(1 - available / horizontal);
          } else {
            step.copy(aim).multiplyScalar(1 - relaxedReach / distance);
          }
          if (!isolated) step.clampLength(0, 0.007);
          palmPoint.add(step);
          wristShift.add(step);
        }
      }
      if (frame.activeNotes.length) fitPalmForPress(frame, blackThumbChord);
      armRoot.copy(palmPoint).addScaledVector(elbowDirection, forearmLength);
      armRotation.setFromUnitVectors(forearmAxis, elbowDirection.negate()).multiply(forearm.rotation);
      // The GLB armature object is in the editor's axis-aligned hand coordinates.
      forearm.bone.position.copy(armRoot);
      forearm.bone.quaternion.copy(armRotation);
      place(palm, palmPoint, palmRotation, armRoot, armRotation);
      for (const digit of digits) poseDigit(digit, frame, blackThumbChord);
      keepFingerOrder();
    },
  };
}
