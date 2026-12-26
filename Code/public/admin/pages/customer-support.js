// Customer support: the same window as Worker support (support.js), for customers who wrote to the team.
import { render as draw } from './support.js';

export { goTo, onLive } from './support.js';
export const render = (root, tools) => draw(root, tools, 'customers');
