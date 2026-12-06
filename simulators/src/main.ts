import { createSimulator } from './app.ts';

createSimulator().listen(3000, '0.0.0.0', () => {
  console.log('Simulators listening on port 3000');
});
