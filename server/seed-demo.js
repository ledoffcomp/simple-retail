import { db, initDatabase, resetDemoDatabase } from './db.js';

initDatabase(db);
resetDemoDatabase(db);
console.log('Демо-база VIP-Plast успешно сброшена и подготовлена.');
