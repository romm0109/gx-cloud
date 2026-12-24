// The launch from "Log in", for someone who has been here before and wants to get in: only the end of
// the first visit's. The button goes off, and one ring of light sweeps out of it onto the next page.
import { BANG, fly, type Film } from './graph';

export const comeback: Film = {
  spots: [{ at: [0, 0, 0], when: BANG, reach: 0, scale: 0 }],
  trails: [],
  meet: BANG,
  clear: 0.75,
  lines: 0,
  look: (t, width, height, at) =>
    fly(
      { t, z: 9, dx: 0, dy: 0, lean: 0, lens: 58, shake: 0, at },
      width,
      height,
    ),
  card: (_i, _t, { right, up }) => ({ at: [0, 0, 0], right, up }),
};
