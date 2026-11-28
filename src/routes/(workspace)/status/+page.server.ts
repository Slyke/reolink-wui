import { runtimeBuild } from '../../../../server/build-info.js';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = ({ setHeaders }) => {
  setHeaders({ 'cache-control': 'private, no-store' });
  return { uiBuild: runtimeBuild };
};
