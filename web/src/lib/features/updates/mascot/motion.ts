export type Phase = "float" | "bounce" | "spin" | "settle" | "celebrate";

/** What the crab as a whole does in one frame. The parts of the body are moved from this (see displacement.ts). */
export type Pose = {
  phase: Phase;
  time: number; // runs all the time: it drives the float and the wobble
  sag: number; // how far the crab has given up, 0 to 1
  velocity: number; // of the twirl
  jump: number;
  sx: number;
  sy: number;
  ax: number;
  ay: number;
  raise: number; // how far the claws are up, 0 to 1
  spinning: boolean;
  confettiDue: boolean; // the claws just went up: spray the confetti now
};

export type MotionInput = { active: boolean; failed: boolean };

export const POWER = 0.65; // how far it moves
export const DRAG = 0.75; // how much the claws and legs lag behind a twirl
export const TAU = Math.PI * 2;
const BOUNCE_S = 1.65;
const CELEBRATE_S = 2.6;
const CONFETTI_AT_S = 0.35; // when the claws are up

/** How far a settling crab is from standing still facing front (radians): below this it is done. */
const SETTLE_DONE = 0.02;

const smooth = (ratio: number) => {
  const clamped = Math.min(1, Math.max(0, ratio));
  return clamped * clamped * (3 - 2 * clamped);
};

function restingPose(): Pose {
  return {
    phase: "float",
    time: 0,
    sag: 0,
    velocity: 0,
    jump: 0,
    sx: 1,
    sy: 1,
    ax: 0,
    ay: 0,
    raise: 0,
    spinning: false,
    confettiDue: false,
  };
}

/**
 * The state machine of the crab. It floats while nothing happens, bounces once when an update starts, then twirls
 * around its vertical axis until the update ends, and settles facing front again. When `celebrate` turns on (an
 * update just finished well) it throws its claws up, hops and sprays confetti. When an update fails, the crab settles
 * on its legs, sags and fades to the error colour.
 */
export class MascotMotion {
  private phase: Phase = "float";
  private time = 0;
  private phaseTime = 0; // since the phase began
  private angle = 0;
  private velocity = 0;
  private settleTarget = 0;
  private wasActive = false;
  private wasCelebrate = false;
  private sag = 0;
  private celebratePending = false; // the crab is busy (bouncing or slowing down): celebrate when it is back to float
  private confettiSpawned = false;

  /** The bounce starts when `active` turns on; the settle starts when it turns off. */
  setActive(now: boolean) {
    if (now && !this.wasActive) this.startUpdate();
    else if (!now && this.wasActive && this.phase === "spin") this.startSettle();
    // A bounce that is still going when the update ends finishes first (see stepBounce).
    this.wasActive = now;
  }

  /** The celebration starts when `celebrate` turns on. A crab that is still turning slows down first. */
  setCelebrate(now: boolean, active: boolean) {
    if (now && !this.wasCelebrate && !active) this.requestCelebrate();
    this.wasCelebrate = now;
  }

  /** Moves the crab on by `dt` seconds. A `still` crab (reduced motion) takes its end pose at once. */
  advance(dt: number, still: boolean, input: MotionInput): Pose {
    this.time += dt;
    this.phaseTime += dt;
    this.easeSag(dt, still, input);
    const pose = restingPose();
    this.stepBounce(pose, input.active);
    this.stepTwirl(pose, dt);
    this.stepCelebrate(pose);
    this.stepFloat(pose);
    return this.finish(pose);
  }

  private startUpdate() {
    this.celebratePending = false;

    if (this.phase === "settle") {
      this.phase = "spin"; // the update came back while the crab was slowing down: keep turning
    } else {
      this.phase = "bounce";
      this.phaseTime = 0;
      this.angle = 0;
      this.velocity = 0;
    }
  }

  private startSettle() {
    this.phase = "settle";
    this.phaseTime = 0;
    this.settleTarget = Math.ceil(this.angle / TAU) * TAU;
  }

  private requestCelebrate() {
    if (this.phase === "float") this.startCelebrate();
    else if (this.phase === "celebrate") this.phaseTime = 0;
    else this.celebratePending = true;
  }

  private startCelebrate() {
    this.phase = "celebrate";
    this.phaseTime = 0;
    this.confettiSpawned = false;
    this.celebratePending = false;
  }

  private backToFloat() {
    this.phase = "float";
    this.phaseTime = 0;
  }

  /** A failed update lets it sag, but only once it faces front and rests. */
  private easeSag(dt: number, still: boolean, input: MotionInput) {
    const target = input.failed && !input.active && this.phase === "float" ? 1 : 0;
    this.sag = still ? target : this.sag + (target - this.sag) * (1 - Math.exp(-3 * dt));
    if (this.sag < 0.001) this.sag = 0;
  }

  private stepBounce(pose: Pose, active: boolean) {
    if (this.phase !== "bounce") return;
    const progress = this.phaseTime / BOUNCE_S;

    if (progress >= 1) {
      this.endBounce(active);
      return;
    }

    const curve = Math.sin(Math.PI * progress);
    pose.jump = curve * 2.3 * POWER;
    const impact = Math.exp(-Math.pow((progress - 0.97) / 0.055, 2));
    pose.sx = 1 + impact * 0.11 * POWER;
    pose.sy = 1 - impact * 0.13 * POWER + curve * 0.08 * POWER;
    pose.ax = Math.sin(this.time * 4) * 0.07 * POWER;
  }

  private endBounce(active: boolean) {
    this.phase = active ? "spin" : "float";
    this.phaseTime = 0;
    if (this.phase === "float" && this.celebratePending) this.startCelebrate();
  }

  private stepTwirl(pose: Pose, dt: number) {
    if (this.phase === "spin") this.speedUp(pose, dt);
    else if (this.phase === "settle") this.slowDown(pose, dt);
  }

  /** Speeds up slowly: the speed only levels off after several seconds. */
  private speedUp(pose: Pose, dt: number) {
    this.velocity += (1.6 * POWER - this.velocity * 0.12) * dt;
    this.angle += this.velocity * dt;
    pose.spinning = true;
  }

  /** Slows down and stops facing front: the speed follows the angle that is left, so the stop is smooth. */
  private slowDown(pose: Pose, dt: number) {
    const left = this.settleTarget - this.angle;

    if (left < SETTLE_DONE) {
      this.endSettle();
      return;
    }

    this.velocity = Math.min(this.velocity, Math.max(left * 2.5, 0.15));
    this.angle += this.velocity * dt;
    pose.spinning = true;
  }

  private endSettle() {
    this.backToFloat();
    this.angle = 0;
    this.velocity = 0;
    if (this.celebratePending) this.startCelebrate();
  }

  private stepCelebrate(pose: Pose) {
    if (this.phase !== "celebrate") return;
    const elapsed = this.phaseTime;

    if (elapsed >= CELEBRATE_S) {
      this.backToFloat();
      return;
    }

    // The claws go up fast, wave, and come down at the end; the crab hops twice meanwhile.
    pose.raise = smooth(elapsed / 0.35) * (1 - smooth((elapsed - (CELEBRATE_S - 0.6)) / 0.6));
    const hop = elapsed - 0.3;
    if (hop > 0 && hop < 1.4) pose.jump = Math.abs(Math.sin((Math.PI * hop) / 0.7)) * 0.9;
    pose.ax = Math.sin(this.time * 9) * 0.03 * pose.raise;
    pose.confettiDue = !this.confettiSpawned && elapsed >= CONFETTI_AT_S;
    if (pose.confettiDue) this.confettiSpawned = true;
  }

  private stepFloat(pose: Pose) {
    if (this.phase !== "float") return;
    // A crab that has given up stops floating.
    pose.jump = Math.sin(this.time * 1.2) * 0.09 * POWER * (1 - this.sag);
    pose.ax = Math.sin(this.time * 0.8) * 0.035 * POWER * (1 - this.sag);
  }

  /** The twirl turns around the vertical axis; while it floats the crab only sways a little. */
  private finish(pose: Pose): Pose {
    pose.phase = this.phase;
    pose.time = this.time;
    pose.sag = this.sag;
    pose.velocity = this.velocity;
    pose.ay = pose.spinning ? this.angle : this.swayAngle();
    return pose;
  }

  private swayAngle(): number {
    return this.phase === "float" ? Math.sin(this.time * 0.7) * 0.035 * POWER * (1 - this.sag) : 0;
  }
}
