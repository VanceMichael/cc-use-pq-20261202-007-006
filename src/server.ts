import { isEntry, surveyConfiguration } from './service/config.js';
import { surveyServer } from './service/http.js';
import { Ledger } from './service/ledger.js';

export function serve(environment = process.env) {
  const settings = surveyConfiguration(environment);
  const ledger = new Ledger(settings.db, settings.catalog);
  const service = surveyServer(ledger);
  service.once('error', error => {
    console.error(error.message);
    ledger.close();
    process.exitCode = 1;
  });
  let stopping = false;
  function stop() {
    if (stopping) return;
    stopping = true;
    service.close(() => ledger.close());
  }
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  service.listen(settings.port, '127.0.0.1', () => {
    const address = service.address();
    if (address && typeof address !== 'string') {
      console.log('水利遗产联合踏勘工作台 http://127.0.0.1:' + address.port);
    }
  });
  return service;
}

if (isEntry(import.meta.url)) {
  try {
    serve();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
