import { expect, test } from "vitest";
import { MascotMotion, type MotionInput, type Pose } from "./motion";

const IDLE: MotionInput = { active: false, failed: false };
const BUSY: MotionInput = { active: true, failed: false };

function run(motion: MascotMotion, input: MotionInput, seconds: number): Pose {
  let pose = motion.advance(0, false, input);
  for (let elapsed = 0; elapsed < seconds; elapsed += 0.03) pose = motion.advance(0.03, false, input);
  return pose;
}

test("a new crab floats", () => {
  expect(new MascotMotion().advance(0.03, false, IDLE).phase).toBe("float");
});

test("an update starts a bounce, then a twirl", () => {
  const motion = new MascotMotion();
  motion.setActive(true);
  expect(run(motion, BUSY, 0.5).phase).toBe("bounce");
  expect(run(motion, BUSY, 1.5).phase).toBe("spin");
});

test("the twirl turns the crab and speeds it up", () => {
  const motion = new MascotMotion();
  motion.setActive(true);
  const early = run(motion, BUSY, 2);
  const late = run(motion, BUSY, 3);
  expect(late.spinning).toBe(true);
  expect(late.velocity).toBeGreaterThan(early.velocity);
});

test("the crab settles and floats again when the update ends", () => {
  const motion = new MascotMotion();
  motion.setActive(true);
  run(motion, BUSY, 5);
  motion.setActive(false);
  expect(run(motion, IDLE, 0.1).phase).toBe("settle");
  expect(run(motion, IDLE, 15).phase).toBe("float");
});

test("a failed idle crab sags toward 1", () => {
  const motion = new MascotMotion();
  const failed = { active: false, failed: true };
  expect(run(motion, failed, 0.5).sag).toBeGreaterThan(0);
  expect(run(motion, failed, 10).sag).toBeGreaterThan(0.99);
});

test("a still crab that failed sags at once", () => {
  expect(new MascotMotion().advance(0, true, { active: false, failed: true }).sag).toBe(1);
});

test("a crab that is updating never sags", () => {
  const motion = new MascotMotion();
  motion.setActive(true);
  expect(run(motion, { active: true, failed: true }, 1).sag).toBe(0);
});

test("a celebration raises the claws and asks for confetti once", () => {
  const motion = new MascotMotion();
  motion.setCelebrate(true, false);
  const due: boolean[] = [];
  for (let step = 0; step < 40; step++) due.push(motion.advance(0.03, false, IDLE).confettiDue);
  expect(due.filter(Boolean)).toHaveLength(1);
  expect(motion.advance(0.03, false, IDLE).raise).toBeGreaterThan(0.9);
});

test("a celebration ends and the crab floats again", () => {
  const motion = new MascotMotion();
  motion.setCelebrate(true, false);
  expect(run(motion, IDLE, 1).phase).toBe("celebrate");
  expect(run(motion, IDLE, 3).phase).toBe("float");
});

test("a crab that is updating does not celebrate", () => {
  const motion = new MascotMotion();
  motion.setActive(true);
  motion.setCelebrate(true, true);
  expect(run(motion, BUSY, 0.5).phase).toBe("bounce");
});

test("a celebration that waits starts when the bounce is over", () => {
  const motion = new MascotMotion();
  motion.setActive(true);
  run(motion, BUSY, 0.3);
  motion.setActive(false);
  motion.setCelebrate(true, false);
  expect(run(motion, IDLE, 2).phase).toBe("celebrate");
});
