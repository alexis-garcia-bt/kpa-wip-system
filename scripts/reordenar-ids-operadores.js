/**
 * REORDENAR IDs DE LA TABLA operadores (1, 2, 3... sin saltos)
 *
 * Uso (desde la carpeta del proyecto, con el archivo .env apuntando a la BD):
 *   node scripts/reordenar-ids-operadores.js            -> solo muestra qué cambiaría (no toca nada)
 *   node scripts/reordenar-ids-operadores.js --aplicar  -> hace el respaldo y aplica el cambio
 *
 * Qué hace con --aplicar:
 *   1. Respaldo: copia operadores y cada tabla que guarda IDs de operador a tablas
 *      respaldo_<tabla>_<fecha> en la misma BD, y guarda operadores en respaldos/*.json.
 *   2. En una sola transacción renumera operadores por orden de ID actual (el más bajo queda en 1)
 *      y actualiza las columnas que apuntan a esos IDs (llaves foráneas y columnas id_operador/operador_id).
 *   3. Verifica contra el respaldo que cada renglón quedó con su ID nuevo; si algo no cuadra, deshace todo.
 *   4. Reinicia el AUTO_INCREMENT al siguiente número libre.
 *
 * El login, el heartbeat y las sesiones guardadas usan el nombre, no el ID, así que nadie pierde su sesión.
 * Correr en un momento sin movimientos (por ejemplo fuera de turno).
 */
try { process.loadEnvFile(); } catch (err) { if (err.code !== 'ENOENT') throw err; }

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const APLICAR = process.argv.includes('--aplicar');
const COLUMNAS_REFERENCIA = ['id_operador', 'operador_id'];

const q = (n) => '`' + String(n).replace(/`/g, '``') + '`';
const sello = () => new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);

async function main() {
    const faltan = ['DB_HOST', 'DB_USER', 'DB_PASSWORD', 'DB_NAME'].filter((v) => !process.env[v]);
    if (faltan.length) throw new Error('Faltan variables de entorno: ' + faltan.join(', '));

    const db = await mysql.createConnection({
        host: process.env.DB_HOST,
        user: process.env.DB_USER,
        password: process.env.DB_PASSWORD,
        database: process.env.DB_NAME,
        port: Number(process.env.DB_PORT) || 3306,
        ssl: process.env.DB_SSL === '0' ? undefined : { rejectUnauthorized: false },
        multipleStatements: false
    });

    try {
        // 1. Llave primaria de operadores
        const [pkOp] = await db.query(
            "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'operadores' AND CONSTRAINT_NAME = 'PRIMARY'"
        );
        if (pkOp.length !== 1) throw new Error('operadores debe tener una llave primaria de una sola columna');
        const colId = pkOp[0].COLUMN_NAME;

        // 2. Columnas que guardan IDs de operador (llaves foráneas + columnas por nombre)
        const [fks] = await db.query(
            "SELECT TABLE_NAME AS tabla, COLUMN_NAME AS columna FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = DATABASE() AND REFERENCED_TABLE_NAME = 'operadores'"
        );
        const [porNombre] = await db.query(
            `SELECT c.TABLE_NAME AS tabla, c.COLUMN_NAME AS columna FROM INFORMATION_SCHEMA.COLUMNS c
             JOIN INFORMATION_SCHEMA.TABLES t ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME AND t.TABLE_TYPE = 'BASE TABLE'
             WHERE c.TABLE_SCHEMA = DATABASE() AND c.TABLE_NAME <> 'operadores' AND c.TABLE_NAME NOT LIKE 'respaldo\\_%'
               AND LOWER(c.COLUMN_NAME) IN (${COLUMNAS_REFERENCIA.map(() => '?').join(', ')})`,
            COLUMNAS_REFERENCIA
        );
        const refs = [];
        [...fks, ...porNombre].forEach((r) => {
            if (!refs.some((x) => x.tabla === r.tabla && x.columna === r.columna)) refs.push({ tabla: r.tabla, columna: r.columna });
        });

        // Cada tabla hija necesita llave primaria de una columna para verificar contra el respaldo
        for (const r of refs) {
            const [pk] = await db.query(
                "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND CONSTRAINT_NAME = 'PRIMARY'",
                [r.tabla]
            );
            if (pk.length !== 1) throw new Error(`La tabla ${r.tabla} no tiene llave primaria de una columna; no se puede reordenar con seguridad`);
            r.pk = pk[0].COLUMN_NAME;
        }

        // 3. Mapa ID actual -> ID nuevo
        const [ops] = await db.query(`SELECT ${q(colId)} AS id, nombre FROM operadores ORDER BY ${q(colId)} ASC`);
        const mapa = ops.map((o, i) => ({ viejo: Number(o.id), nuevo: i + 1, nombre: o.nombre }));
        const cambios = mapa.filter((m) => m.viejo !== m.nuevo);

        console.log(`\nTabla operadores: ${ops.length} registros, columna ${colId}.`);
        console.log(refs.length
            ? 'Columnas que guardan IDs de operador: ' + refs.map((r) => `${r.tabla}.${r.columna}`).join(', ')
            : 'Ninguna otra tabla guarda IDs de operador.');

        if (!cambios.length) {
            console.log('\nLos IDs ya son consecutivos. No hay nada que cambiar.');
            await db.query(`ALTER TABLE operadores AUTO_INCREMENT = ${ops.length + 1}`).catch(() => {});
            return;
        }

        console.log('\nCambios de ID:');
        cambios.forEach((m) => console.log(`  #${m.viejo} -> #${m.nuevo}  ${m.nombre}`));

        for (const r of refs) {
            const [cnt] = await db.query(
                `SELECT COUNT(*) AS n FROM ${q(r.tabla)} WHERE ${q(r.columna)} IN (?)`, [cambios.map((m) => m.viejo)]
            );
            const [huerf] = await db.query(
                `SELECT COUNT(*) AS n FROM ${q(r.tabla)} t LEFT JOIN operadores o ON o.${q(colId)} = t.${q(r.columna)}
                 WHERE t.${q(r.columna)} IS NOT NULL AND o.${q(colId)} IS NULL`
            );
            console.log(`  ${r.tabla}.${r.columna}: ${cnt[0].n} renglones cambian` +
                (huerf[0].n ? `, ${huerf[0].n} apuntan a operadores que ya no existen (se dejan igual)` : ''));
        }

        if (!APLICAR) {
            console.log('\nModo prueba: no se cambió nada. Para aplicar: node scripts/reordenar-ids-operadores.js --aplicar\n');
            return;
        }

        // 4. Respaldo
        const s = sello();
        const respaldos = {};
        const tablasRespaldar = ['operadores', ...new Set(refs.map((r) => r.tabla))];
        for (const t of tablasRespaldar) {
            const nombre = `respaldo_${t}_${s}`.slice(0, 64);
            await db.query(`CREATE TABLE ${q(nombre)} LIKE ${q(t)}`);
            await db.query(`INSERT INTO ${q(nombre)} SELECT * FROM ${q(t)}`);
            respaldos[t] = nombre;
            console.log(`Respaldo creado: ${nombre}`);
        }
        const [todosOps] = await db.query('SELECT * FROM operadores');
        const carpeta = path.join(__dirname, '..', 'respaldos');
        fs.mkdirSync(carpeta, { recursive: true });
        const archivo = path.join(carpeta, `operadores_${s}.json`);
        fs.writeFileSync(archivo, JSON.stringify({ fecha: new Date().toISOString(), mapa, operadores: todosOps }, null, 2));
        console.log(`Respaldo JSON: ${archivo}`);

        // 5. Renumerar en una transacción
        const casoIds = (expr) => `CASE ${expr} ${cambios.map((m) => `WHEN ${m.viejo} THEN ${m.nuevo}`).join(' ')} ELSE ${expr} END`;
        const viejos = cambios.map((m) => m.viejo);

        await db.query('SET FOREIGN_KEY_CHECKS = 0');
        await db.beginTransaction();
        try {
            // Los IDs nuevos siempre son <= a los viejos: en orden ascendente nunca chocan
            await db.query(
                `UPDATE operadores SET ${q(colId)} = ${casoIds(q(colId))} WHERE ${q(colId)} IN (?) ORDER BY ${q(colId)} ASC`, [viejos]
            );
            // Las tablas hijas toman el valor original del respaldo, así no importa si la BD
            // hizo ON UPDATE CASCADE por su cuenta
            for (const r of refs) {
                await db.query(
                    `UPDATE ${q(r.tabla)} t JOIN ${q(respaldos[r.tabla])} b ON b.${q(r.pk)} = t.${q(r.pk)}
                     SET t.${q(r.columna)} = ${casoIds('b.' + q(r.columna))}
                     WHERE b.${q(r.columna)} IN (?)`, [viejos]
                );
            }

            // 6. Verificación contra el respaldo
            const [vOps] = await db.query(
                `SELECT COUNT(*) AS n, MIN(${q(colId)}) AS mn, MAX(${q(colId)}) AS mx FROM operadores`
            );
            if (Number(vOps[0].n) !== ops.length || Number(vOps[0].mn) !== 1 || Number(vOps[0].mx) !== ops.length) {
                throw new Error('Verificación de operadores falló');
            }
            const [vNom] = await db.query(
                `SELECT COUNT(*) AS n FROM ${q(respaldos.operadores)} b
                 LEFT JOIN operadores o ON o.${q(colId)} = ${casoIds('b.' + q(colId))}
                 WHERE o.${q(colId)} IS NULL OR NOT (o.nombre <=> b.nombre)`
            );
            if (Number(vNom[0].n) !== 0) throw new Error('Verificación de nombres falló');
            for (const r of refs) {
                const [v] = await db.query(
                    `SELECT COUNT(*) AS n FROM ${q(r.tabla)} t JOIN ${q(respaldos[r.tabla])} b ON b.${q(r.pk)} = t.${q(r.pk)}
                     WHERE NOT (t.${q(r.columna)} <=> ${casoIds('b.' + q(r.columna))})`
                );
                if (Number(v[0].n) !== 0) throw new Error(`Verificación de ${r.tabla}.${r.columna} falló (${v[0].n} renglones)`);
            }
            await db.commit();
        } catch (err) {
            await db.rollback();
            throw err;
        } finally {
            await db.query('SET FOREIGN_KEY_CHECKS = 1');
        }

        // 7. AUTO_INCREMENT al siguiente libre
        await db.query(`ALTER TABLE operadores AUTO_INCREMENT = ${ops.length + 1}`);

        console.log(`\nListo: IDs del 1 al ${ops.length}, siguiente ID ${ops.length + 1}.`);
        console.log('Para regresar al estado anterior (si hiciera falta):');
        tablasRespaldar.forEach((t) => console.log(`  DELETE FROM ${t}; INSERT INTO ${t} SELECT * FROM ${respaldos[t]};`));
        console.log('  (con SET FOREIGN_KEY_CHECKS = 0 antes y = 1 después)\n');
    } finally {
        await db.end();
    }
}

main().catch((err) => {
    console.error('\nError:', err.message);
    console.error('Si el error salió antes de "Listo", los IDs no cambiaron (se deshizo la transacción).\n');
    process.exit(1);
});
