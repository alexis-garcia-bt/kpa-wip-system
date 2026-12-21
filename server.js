/**
 
 * KPA PACKAGING & HANDLING SOLUTIONS - BACKEND ARCHITECTURE (NODE.JS & EXPRESS)
 * Versión Final 11.0.0 - Soporte para Fecha de Proceso y Control de Racks
 
 */ 
// Carga el archivo .env en desarrollo local (en Render las variables vienen del panel).
try {
    process.loadEnvFile();
} catch (err) {
    if (err.code !== 'ENOENT') throw err;
}

const faltantes = ['DB_HOST', 'DB_USER', 'DB_PASSWORD', 'DB_NAME'].filter((v) => !process.env[v]);
if (faltantes.length) {
    console.error(' [KPA Configuración]: Faltan variables de entorno: ' + faltantes.join(', '));
    process.exit(1);
}

const express = require('express');
const mysql = require('mysql2');
const cors = require('cors');

const app = express();
app.use(express.json());
app.use(cors());

// PWA: el manifest y el service worker se sirven desde la raíz con su tipo correcto.
// El service worker nunca se guarda en caché HTTP para que las actualizaciones lleguen al instante.
app.get('/manifest.json', (req, res) => {
    res.type('application/manifest+json');
    res.sendFile(__dirname + '/manifest.json');
});
app.get('/service-worker.js', (req, res) => {
    res.type('application/javascript');
    res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.set('Service-Worker-Allowed', '/');
    res.sendFile(__dirname + '/service-worker.js');
});

app.use(express.static(__dirname, { dotfiles: 'ignore' }));
// Las credenciales se leen de variables de entorno (archivo .env en local, panel de Render en producción).
const dbConfig = {
    host: process.env.DB_HOST,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    port: Number(process.env.DB_PORT) || 3306,
    ssl: { rejectUnauthorized: false },
    connectTimeout: 20000,
    waitForConnections: true,
    connectionLimit: 2,
    queueLimit: 0,
    // Mantiene vivas las conexiones y suelta las que llevan rato sin usarse, antes de que
    // Clever Cloud las corte por su cuenta y el servidor intente usar una conexión muerta.
    enableKeepAlive: true,
    keepAliveInitialDelay: 10000,
    maxIdle: 1,
    idleTimeout: 60000
};


// Ruta pública de salud: la usa cron-job.org para mantener despierto el servicio en Render.
// No pide sesión, no consulta la base de datos y no devuelve ningún dato del sistema.
app.get('/api/health', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ status: 'ok' });
});

app.get('/', (req, res) => {
    res.sendFile(__dirname + '/index.html');
});

// Usamos un pool en lugar de una conexión única para evitar fugas de memoria RAM
const db = mysql.createPool(dbConfig);

// Si la base de datos corta una conexión, solo se registra: el pool abre otra en la siguiente consulta.
db.on('connection', (conexion) => {
    conexion.on('error', (err) => {
        console.error(' [KPA Base de Datos]: Conexión cerrada por el servidor:', err.code || err.message);
    });
});

// Red de seguridad: un error inesperado en una ruta no debe tumbar todo el servidor.
// Sin esto, Render reinicia el proceso y mientras tanto responde 503 (y cron-job.org cuenta fallas).
process.on('uncaughtException', (err) => {
    console.error(' [KPA Servidor]: Error no controlado (el servidor sigue arriba):', err && err.stack || err);
});
process.on('unhandledRejection', (motivo) => {
    console.error(' [KPA Servidor]: Promesa rechazada sin manejar (el servidor sigue arriba):', motivo && motivo.stack || motivo);
});
let estaConectado = true;

// Verificamos la conexión inicial del pool
db.getConnection((err, connection) => {
    if (err) {
        estaConectado = false;
        console.error(' [KPA Base de Datos]: Error al conectar con Clever Cloud:', err.message);
    } else {
        estaConectado = true;
        console.log(' [KPA Base de Datos]: Conectado exitosamente con Clever Cloud (Pool activo).');
        connection.release();
    }
});
// ======================================================================
// SESIÓN Y PERMISOS (token firmado por el servidor)
// ======================================================================
// El login valida el PIN aquí (POST /api/sesion) y regresa un token firmado (HMAC) con el nombre
// y el rol de la BD. Todas las rutas que leen o cambian datos exigen ese token y vuelven a confirmar
// en la BD que la persona siga existiendo con un rol permitido (con un caché corto de 20 s).
const crypto = require('crypto');
if (!process.env.SESSION_SECRET) {
    console.warn(' [KPA Seguridad]: SESSION_SECRET no está configurada. Se usa una clave derivada; configúrala en Render para producción.');
}
const SECRETO_SESION = process.env.SESSION_SECRET
    || (process.env.DB_PASSWORD ? crypto.createHash('sha256').update('kpa-sesion:' + process.env.DB_PASSWORD).digest('hex') : null)
    || crypto.randomBytes(32).toString('hex');
const DURACION_TOKEN_MS = 30 * 24 * 60 * 60 * 1000; // 30 días (sesión recordada en el celular)

// Normaliza nombres: mayúsculas, sin espacios al inicio/fin y sin espacios dobles
const normalizarNombre = (n) => String(n || '').toUpperCase().replace(/\s+/g, ' ').trim();

const firmarToken = (datos) => {
    const cuerpo = Buffer.from(JSON.stringify(datos)).toString('base64url');
    const firma = crypto.createHmac('sha256', SECRETO_SESION).update(cuerpo).digest('base64url');
    return `${cuerpo}.${firma}`;
};

const leerToken = (token) => {
    if (!token || typeof token !== 'string' || token.indexOf('.') < 0) return null;
    const [cuerpo, firma] = token.split('.');
    const esperada = crypto.createHmac('sha256', SECRETO_SESION).update(cuerpo).digest('base64url');
    const a = Buffer.from(String(firma || ''));
    const b = Buffer.from(esperada);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    try {
        const datos = JSON.parse(Buffer.from(cuerpo, 'base64url').toString('utf8'));
        if (!datos || !datos.exp || Date.now() > datos.exp) return null;
        return datos;
    } catch { return null; }
};

const tokenDeSolicitud = (req) => {
    const auth = req.get('Authorization') || '';
    return leerToken(auth.startsWith('Bearer ') ? auth.slice(7).trim() : '');
};

const buscarOperadorPorNombre = (nombre, cb) => {
    db.query("SELECT * FROM operadores WHERE UPPER(TRIM(nombre)) = ? LIMIT 1", [nombre], (err, filas) => {
        if (err) return cb(err, null);
        cb(null, filas && filas[0] ? filas[0] : null);
    });
};

// Caché corto del rol vigente para no consultar la BD en cada latido (heartbeat) o lectura.
// Se limpia al dar de alta, editar o borrar personal.
const DURACION_CACHE_ROL_MS = 20 * 1000;
const cacheRoles = new Map(); // nombre -> { op, vence }
const invalidarCacheRoles = () => cacheRoles.clear();
function operadorVigente(nombre, cb) {
    const guardado = cacheRoles.get(nombre);
    if (guardado && guardado.vence > Date.now()) return cb(null, guardado.op);
    buscarOperadorPorNombre(nombre, (err, fila) => {
        if (err) return cb(err);
        const op = fila ? {
            id: fila.id_operador || fila.id || null,
            rol: String(fila.rol || fila.tipo || '').toUpperCase().trim()
        } : null;
        cacheRoles.set(nombre, { op, vence: Date.now() + DURACION_CACHE_ROL_MS });
        if (cacheRoles.size > 300) cacheRoles.delete(cacheRoles.keys().next().value);
        cb(null, op);
    });
}

const ROLES_TODOS = ['ADMIN', 'LIDER', 'MONTACARGUISTA', 'PRODUCCION'];
const ROLES_BITACORA = ['ADMIN', 'LIDER', 'MONTACARGUISTA'];
const MSG_SESION_INVALIDA = 'Tu sesión expiró o no es válida. Vuelve a iniciar sesión.';

// Middleware: token válido + rol permitido, confirmado contra la BD.
// Deja en req: sesionNombre, sesionRol, sesionId (y adminNombre por compatibilidad).
const exigirSesion = (rolesPermitidos, msgSinPermiso) => (req, res, next) => {
    const datos = tokenDeSolicitud(req);
    if (!datos) return res.status(401).json({ error: MSG_SESION_INVALIDA, sesion_invalida: true });
    if (!rolesPermitidos.includes(datos.rol)) return res.status(403).json({ error: msgSinPermiso });
    if (!db || !estaConectado) return res.status(503).json({ error: 'Sin conexión con la base de datos. Intenta de nuevo en un momento.' });
    operadorVigente(datos.nombre, (err, op) => {
        if (err) {
            console.error(' [KPA Seguridad]: no se pudo validar la sesión:', err.message);
            return res.status(500).json({ error: 'No se pudo validar tu sesión. Intenta de nuevo.' });
        }
        // Lo borraron o le cambiaron el rol: la sesión ya no vale
        if (!op || op.rol !== datos.rol) return res.status(401).json({ error: MSG_SESION_INVALIDA, sesion_invalida: true });
        if (!rolesPermitidos.includes(op.rol)) return res.status(403).json({ error: msgSinPermiso });
        req.sesionNombre = datos.nombre;
        req.sesionRol = op.rol;
        req.sesionId = op.id;
        req.adminNombre = datos.nombre;
        next();
    });
};

const conSesion = exigirSesion(ROLES_TODOS, 'Tu rol no tiene acceso a esta función.');
const soloAdmin = exigirSesion(['ADMIN'], 'Acceso restringido a administradores.');
const soloBitacora = exigirSesion(ROLES_BITACORA, 'Tu rol no tiene acceso a la bitácora.');

// El Admin 1 es el administrador principal (Alexis). En la BD su rol es ADMIN como los demás:
// se identifica por nombre (mismo criterio que el frontend) y además debe tener rol ADMIN vigente.
// Se puede cambiar con la variable de entorno SUPER_ADMIN_NOMBRE.
const SUPER_ADMIN_NOMBRE = normalizarNombre(process.env.SUPER_ADMIN_NOMBRE || 'ALEXIS GARCIA');
const esSuperAdmin = (nombre) => !!SUPER_ADMIN_NOMBRE && normalizarNombre(nombre).includes(SUPER_ADMIN_NOMBRE);

const soloSuperAdmin = (req, res, next) => {
    soloAdmin(req, res, () => {
        if (!esSuperAdmin(req.sesionNombre)) return res.status(403).json({ error: 'Acceso restringido al Admin 1 (administrador principal).' });
        next();
    });
};

// Quién hizo la acción, para avisos y registros: siempre el usuario del token
const usuarioDeSesion = (req) => req.sesionNombre ? `${req.sesionNombre} (${req.sesionRol})` : 'NO IDENTIFICADO';

// Agrega la columna 'pin' a operadores si no existe
db.query("ALTER TABLE operadores ADD COLUMN pin VARCHAR(50)", (err) => {
    if (err && err.code !== 'ER_DUP_FIELDNAME') {
        console.log("Nota columna pin:", err.message);
    } else {
        console.log(" [KPA BD]: Columna 'pin' verificada y lista en Clever Cloud.");
    }
    asegurarPinSuperAdmin();
});

// PIN fijo del Admin 1: se lee de la variable de entorno SUPER_ADMIN_PIN (en Render) y se escribe
// en la BD en cada arranque, así nunca se pierde ni lo cambia nadie desde la pantalla.
// No se escribe en el código porque el repositorio es público.
const PIN_SUPER_ADMIN = String(process.env.SUPER_ADMIN_PIN || '').trim().toUpperCase();
function asegurarPinSuperAdmin() {
    if (!PIN_SUPER_ADMIN) {
        return console.warn(' [KPA Seguridad]: SUPER_ADMIN_PIN no está configurada; el PIN del Admin 1 es el que tenga en la BD.');
    }
    db.query("SELECT id_operador, nombre, rol, pin FROM operadores", (err, filas) => {
        if (err) return console.error(' [KPA Seguridad]: no se pudo revisar el PIN del Admin 1:', err.message);
        const admin1 = (filas || []).filter(f => esSuperAdmin(f.nombre) && String(f.rol || '').toUpperCase().trim() === 'ADMIN');
        if (!admin1.length) return console.warn(' [KPA Seguridad]: no se encontró al Admin 1 en operadores.');
        admin1.forEach(f => {
            if (String(f.pin || '').trim().toUpperCase() === PIN_SUPER_ADMIN) return;
            db.query("UPDATE operadores SET pin = ? WHERE id_operador = ?", [PIN_SUPER_ADMIN, f.id_operador], (errU) => {
                if (errU) console.error(' [KPA Seguridad]: no se pudo fijar el PIN del Admin 1:', errU.message);
                else { invalidarCacheRoles(); console.log(' [KPA Seguridad]: PIN del Admin 1 restablecido desde SUPER_ADMIN_PIN.'); }
            });
        });
    });
}
db.query("ALTER TABLE operadores ADD COLUMN last_seen DATETIME NULL", (err) => {
    if (err && err.code !== 'ER_DUP_FIELDNAME') console.log("Nota last_seen:", err.message);
    else console.log(" [KPA BD]: Columna 'last_seen' verificada.");
});
// Rol PRODUCCION: si la columna 'rol' es ENUM y no lo incluye, se agrega al arranque
db.query(
    "SELECT COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'operadores' AND COLUMN_NAME = 'rol'",
    (err, filas) => {
        if (err || !filas || !filas.length) return console.log("Nota rol PRODUCCION:", err ? err.message : 'columna rol no encontrada');
        const tipo = String(filas[0].COLUMN_TYPE || '');
        if (!/^enum\(/i.test(tipo)) return console.log(` [KPA BD]: Columna 'rol' es ${tipo}, acepta PRODUCCION sin cambios.`);
        if (/'PRODUCCION'/i.test(tipo)) return console.log(" [KPA BD]: ENUM 'rol' ya incluye PRODUCCION.");
        const nuevoTipo = tipo.replace(/\)\s*$/, ",'PRODUCCION')");
        const nulo = filas[0].IS_NULLABLE === 'NO' ? ' NOT NULL' : ' NULL';
        const def = filas[0].COLUMN_DEFAULT != null ? ` DEFAULT ${db.escape(String(filas[0].COLUMN_DEFAULT).replace(/^'|'$/g, ''))}` : '';
        db.query(`ALTER TABLE operadores MODIFY COLUMN rol ${nuevoTipo}${nulo}${def}`, (errAlt) => {
            if (errAlt) console.log("Nota rol PRODUCCION:", errAlt.message);
            else console.log(" [KPA BD]: ENUM 'rol' ampliado con PRODUCCION.");
        });
    }
);
// Paso 6: detalle de componentes por tarima (una ENTRADA puede traer varios componentes)
db.query(`
    CREATE TABLE IF NOT EXISTS tarima_componentes (
        id_componente   INT AUTO_INCREMENT PRIMARY KEY,
        id_movimiento   INT          NOT NULL,
        proyecto_base   VARCHAR(100) NOT NULL,
        componente      VARCHAR(60)  NOT NULL,
        piezas          INT          NOT NULL,
        creado_en       DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_tc_movimiento (id_movimiento),
        INDEX idx_tc_proyecto (proyecto_base, componente),
        UNIQUE KEY uq_tc_mov_comp (id_movimiento, componente),
        CONSTRAINT fk_tc_movimiento FOREIGN KEY (id_movimiento)
            REFERENCES movimientos (id_movimiento) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
`, (err) => {
    if (err) console.log("Nota tarima_componentes:", err.message);
    else console.log(" [KPA BD]: Tabla 'tarima_componentes' verificada.");
});

// Registro de sugerencias de ubicación (KPA AI SLOTTING) para entrenar un futuro modelo.
// Cada clic en "Sugerir Mejor Ubicación con IA" crea un renglón; al guardar el movimiento
// se completa con la ubicación final elegida y si se aceptó (aceptada = NULL: nunca se guardó).
db.query(`
    CREATE TABLE IF NOT EXISTS sugerencias_ia_log (
        id_sugerencia     INT AUTO_INCREMENT PRIMARY KEY,
        id_proyecto       VARCHAR(100) NOT NULL,
        cantidad          INT          NOT NULL DEFAULT 0,
        operador          VARCHAR(100) NOT NULL DEFAULT 'NO IDENTIFICADO',
        rack_sugerido     VARCHAR(20)  NOT NULL,
        nivel_sugerido    VARCHAR(20)  NULL,
        lado_sugerido     VARCHAR(20)  NULL,
        ubicacion_sugerida VARCHAR(150) NOT NULL,
        rack_final        VARCHAR(20)  NULL,
        nivel_final       VARCHAR(20)  NULL,
        lado_final        VARCHAR(40)  NULL,
        ubicacion_final   VARCHAR(150) NULL,
        aceptada          TINYINT(1)   NULL,
        id_movimiento     INT          NULL,
        creado_en         DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
        resuelto_en       DATETIME     NULL,
        INDEX idx_sia_operador_rack (operador, rack_sugerido, aceptada),
        INDEX idx_sia_proyecto (id_proyecto)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
`, (err) => {
    if (err) console.log("Nota sugerencias_ia_log:", err.message);
    else console.log(" [KPA BD]: Tabla 'sugerencias_ia_log' verificada.");
});

// Lee los componentes y los agrupa por id_movimiento. Si la tabla aún no existe, regresa {}.
function cargarComponentesPorMovimiento(cb) {
    db.query("SELECT id_movimiento, componente, piezas FROM tarima_componentes ORDER BY id_componente ASC", (err, filas) => {
        const mapa = {};
        if (!err && filas) {
            filas.forEach(f => {
                (mapa[f.id_movimiento] = mapa[f.id_movimiento] || []).push({ componente: f.componente, piezas: f.piezas });
            });
        }
        cb(mapa);
    });
}

// Valida y normaliza el array de componentes de una tarima. Regresa { lista } o { error }.
function normalizarComponentes(raw) {
    if (!Array.isArray(raw)) return { lista: null };
    if (raw.length === 0 || raw.length > 20) return { error: 'La tarima debe tener entre 1 y 20 componentes.' };
    const agrupados = {};
    for (const c of raw) {
        const nombre = String((c && c.componente) || '').toUpperCase().trim().slice(0, 60);
        const pzas = Number(c && c.piezas);
        if (!nombre) return { error: 'Cada componente necesita un nombre.' };
        if (!Number.isInteger(pzas) || pzas <= 0) return { error: `Piezas inválidas para ${nombre}.` };
        agrupados[nombre] = (agrupados[nombre] || 0) + pzas;
    }
    return { lista: Object.entries(agrupados).map(([componente, piezas]) => ({ componente, piezas })) };
}

// Coordenada única estándar de una tarima en el inventario (la usan calcularInventario
// y la validación de SALIDA para que ambas hablen exactamente de la misma ubicación).
// Ej: "EXP0001__RACK 1__N1__IZQUIERDO__POS 1"
function generarClaveUbicacion(proy, rackVal, nivelVal, ladoVal, posVal, textoUbicacion) {
    let r = 'SIN_RACK', n = '1', l = 'GENERAL', p = '1';

    if (textoUbicacion) {
        const matchR = textoUbicacion.match(/RACK\s*([0-9A-Z]+)/i);
        const matchN = textoUbicacion.match(/Nivel:?\s*([0-9A-Z]+)/i);
        const matchL = textoUbicacion.match(/Lado:?\s*([0-9A-Z]+)/i);
        const matchP = textoUbicacion.match(/Pos:?\s*([0-9A-Z]+)/i);

        if (matchR) r = matchR[1].toUpperCase().replace('RACK', '').replace('R', '').trim();
        if (matchN) n = matchN[1].toUpperCase().replace('NIVEL', '').replace('N', '').trim();
        if (matchL) l = matchL[1].toUpperCase().trim();
        if (matchP) p = matchP[1].toUpperCase().trim();

        // Origen en suelo: "Procedencia: PISO" / "Procedencia: LOTE 6"
        const matchSuelo = textoUbicacion.match(/Procedencia:\s*(PISO|LOTE\s*6)/i);
        if (matchSuelo) {
            r = matchSuelo[1].toUpperCase().replace(/\s+/g, ' ');
            n = 'SUELO'; l = 'SUELO'; p = '1';
        }
    }

    if (rackVal && rackVal !== 'N/A') r = rackVal.toString().toUpperCase().replace('RACK', '').replace('R', '').trim();
    if (nivelVal && nivelVal !== 'N/A') n = nivelVal.toString().toUpperCase().replace('NIVEL', '').replace('N', '').trim();
    // Solo la primera palabra del lado ("DERECHO [CON ESPACIO]" -> "DERECHO"),
    // igual que el texto "Lado: DERECHO" de la ubicación de origen
    if (ladoVal && ladoVal !== 'N/A') {
        const primera = ladoVal.toString().toUpperCase().match(/[0-9A-Z]+/);
        if (primera) l = primera[0];
    }
    if (posVal && posVal !== 'N/A') p = posVal.toString().toUpperCase().trim();

    return `${proy}__RACK ${r}__NIVEL ${n}__${l}__POS ${p}`;
}

// Reconstruye el inventario vivo (piezas por proyecto y ubicación exacta) a partir
// de todos los movimientos: ENTRADA suma, SALIDA resta, REUBICACIÓN mueve.
// Lo usan /api/materiales y la validación de posición ocupada de las ENTRADAS.
// Clave exacta de la tarima ("RACK 3__NIVEL 2__IZQUIERDO__POS 1") tal como la regresa /api/materiales
// en clave_ubicacion. Regresa la clave normalizada o '' si no tiene ese formato.
function normalizarClaveTarima(raw) {
    const c = String(raw || '').toUpperCase().trim();
    return /^RACK [^_]+__NIVEL [^_]+__[^_]+__POS [^_]+$/.test(c) ? c : '';
}

// Una SALIDA / REUBICACIÓN puede guardar la clave exacta de la tarima al final del origen
// ("... [CLAVE RACK 3__NIVEL 2__IZQUIERDO__POS 1]") cuando el texto solo no la reproduce igual.
const MARCA_CLAVE = /\s*\[CLAVE ([^\]]+)\]\s*$/i;
function claveOrigenMovimiento(proy, textoOrigen) {
    const m = String(textoOrigen || '').match(MARCA_CLAVE);
    if (m) return `${proy}__${m[1].toUpperCase().trim()}`;
    return generarClaveUbicacion(proy, null, null, null, null, textoOrigen);
}

function calcularInventario(filas, compsPorMov) {
    const inventarioMap = {};

    filas.forEach(item => {
        const proy = (item.proyecto || item.codigo_material || item.material || 'GENERAL').toUpperCase().trim();
        const tipo = (item.tipo_movimiento || 'ENTRADA').toUpperCase().trim();
        const cant = parseInt(item.piezas !== undefined ? item.piezas : (item.cantidad || 0), 10) || 0;

        if (tipo === 'ENTRADA') {
          // Tarima con varios componentes: cada uno cuenta como "BASE-COMPONENTE" en la misma ubicación
          const compsTarima = compsPorMov[item.id_movimiento];
          const partes = (compsTarima && compsTarima.length)
              ? compsTarima.map(c => ({ proy: `${proy}-${String(c.componente).toUpperCase().trim()}`, cant: parseInt(c.piezas, 10) || 0 }))
              : [{ proy, cant }];

          partes.forEach(({ proy, cant }) => {
            const clave = generarClaveUbicacion(proy, item.rack, item.nivel, item.lado, item.posicion, item.ubicacion_destino);

            if (!inventarioMap[clave]) {
                inventarioMap[clave] = {
                    id: item.id || item.id_movimiento || 0,
                    proyecto: proy,
                    piezas: 0,
                    rack: (item.rack && item.rack !== 'N/A') ? item.rack : 'N/A',
                    ubicacion_destino: item.ubicacion_destino || 'N/A',
                    personal: item.nombre_operador || item.personal || item.operador || 'OPERADOR KPA',
                    fecha_hora: item.fecha_hora || 'Reciente',
                    fecha_proceso: item.fecha_proceso || ''
                };
            }

            inventarioMap[clave].piezas += cant;
            inventarioMap[clave].ubicacion_destino = item.ubicacion_destino || inventarioMap[clave].ubicacion_destino;
            if (item.fecha_proceso) inventarioMap[clave].fecha_proceso = item.fecha_proceso;
            inventarioMap[clave].fecha_hora = item.fecha_hora || inventarioMap[clave].fecha_hora;
            inventarioMap[clave].personal = item.nombre_operador || item.personal || inventarioMap[clave].personal;
          });

        } else if (tipo === 'SALIDA') {
            // Busca la coordenada exacta de origen de donde se retiró
            const claveOrigen = claveOrigenMovimiento(proy, item.ubicacion_origen);

            if (inventarioMap[claveOrigen]) {
                inventarioMap[claveOrigen].piezas -= cant;
                inventarioMap[claveOrigen].fecha_hora = item.fecha_hora || inventarioMap[claveOrigen].fecha_hora;
            } else {
                // Solo para SALIDAS antiguas guardadas sin coordenada exacta: desde que POST /api/movimientos
                // valida la ubicación exacta (validarStockSalida), toda SALIDA nueva cae en el if de arriba.
                // Se conserva para no alterar el inventario que ya existe.
                for (let k in inventarioMap) {
                    if (k.startsWith(`${proy}__`) && inventarioMap[k].piezas >= cant) {
                        inventarioMap[k].piezas -= cant;
                        break;
                    }
                }
            }

        } else if (tipo === 'REUBICACION') {
            const claveOrigen = claveOrigenMovimiento(proy, item.ubicacion_origen);
            const claveDestino = generarClaveUbicacion(proy, item.rack, item.nivel, item.lado, item.posicion, item.ubicacion_destino);

            if (inventarioMap[claveOrigen]) {
                inventarioMap[claveOrigen].piezas -= cant;
            } else {
                // Mismo respaldo que SALIDA: descuenta del primer hueco del proyecto con piezas suficientes
                for (let k in inventarioMap) {
                    if (k.startsWith(`${proy}__`) && k !== claveDestino && inventarioMap[k].piezas >= cant) {
                        inventarioMap[k].piezas -= cant;
                        break;
                    }
                }
            }

            if (!inventarioMap[claveDestino]) {
                inventarioMap[claveDestino] = {
                    id: item.id || item.id_movimiento || 0,
                    proyecto: proy,
                    piezas: 0,
                    rack: (item.rack && item.rack !== 'N/A') ? item.rack : 'N/A',
                    ubicacion_destino: item.ubicacion_destino || 'N/A',
                    personal: item.nombre_operador || item.personal || 'OPERADOR KPA',
                    fecha_hora: item.fecha_hora || 'Reciente',
                    fecha_proceso: item.fecha_proceso || ''
                };
            }
            inventarioMap[claveDestino].piezas += cant;
            inventarioMap[claveDestino].ubicacion_destino = item.ubicacion_destino;
        }
    });

    return inventarioMap;
}

// Normaliza una coordenada de rack igual que calcularInventario arma sus claves
// ("RACK 3" -> "3", "NIVEL 2" -> "2", "IZQUIERDO [CON ESPACIO]" -> "IZQUIERDO", "AMBOS (...)" -> "AMBOS").
function normalizarCoordenada(rack, nivel, lado, pos) {
    const r = String(rack || '').toUpperCase().replace('RACK', '').replace('R', '').trim();
    const n = String(nivel || '').toUpperCase().replace('NIVEL', '').replace('N', '').trim();
    let l = (String(lado || '').toUpperCase().match(/[0-9A-Z]+/) || [''])[0];
    if (l.startsWith('IZQ')) l = 'IZQUIERDO';
    else if (l.startsWith('DER')) l = 'DERECHO';
    else if (l === 'MANGA') l = 'AMBOS';
    return { r, n, l, p: String(pos || '').toUpperCase().trim() };
}

// Una tarima en "AMBOS" (manga) ocupa los dos lados
const ladosSeTraslapan = (a, b) => a === b || a === 'AMBOS' || b === 'AMBOS';

// MANGA y MEDIA MANGA (y nombres viejos del stock que contengan MANGA) ocupan los dos lados del rack
const esComponenteManga = (nombre) => /MANGA/.test(String(nombre || '').toUpperCase());

// Marca que deja un lado lleno aunque tenga una sola tarima (solo la elige el operador)
const MARCA_LLENO = '[LLENO AL TOPE]';

// Un lado ya no admite tarimas si alguna de las que tiene quedó marcada "LLENO AL TOPE" por el operador
// (la tarima es tan grande que no cabe nada encima). Una manga ocupa los dos lados de su posición pero
// NO llena el lado: se puede apilar encima. Las 5 posiciones ocupadas se revisan aparte (MAX_POSICION_APILADA).
const tarimaLlenaLado = (t) => /LLENO/i.test(t.ubicacion || '');

// Tarimas que HOY tienen piezas en ese rack + nivel (y lado traslapado).
// Regresa [{ r, n, l, p, proyecto, piezas, ubicacion }]. Las posiciones liberadas por SALIDA/REUBICACIÓN ya no aparecen.
function tarimasEnLado(inventarioMap, coord) {
    const res = [];
    for (const [clave, item] of Object.entries(inventarioMap)) {
        if (!(item.piezas > 0)) continue;
        // Clave: PROYECTO__RACK r__NIVEL n__LADO__POS p (se toman las 4 últimas partes)
        const [rackK, nivelK, ladoK, posK] = clave.split('__').slice(-4);
        const c = normalizarCoordenada(rackK, nivelK, ladoK, posK.replace(/^POS\s*/, ''));
        if (c.r === coord.r && c.n === coord.n && ladosSeTraslapan(c.l, coord.l)) {
            res.push({ ...c, proyecto: item.proyecto, piezas: item.piezas, ubicacion: item.ubicacion_destino || '' });
        }
    }
    return res;
}

// Máximo de tarimas apiladas en una misma columna (Rack + Nivel + Lado)
const MAX_POSICION_APILADA = 5;

// REACOMODO DEL APILADO: cuando una SALIDA deja vacía una posición de rack, las tarimas que estaban
// arriba bajan una posición (la 3 pasa a 2, la 4 a 3...). El inventario se calcula a partir de
// los movimientos, así que la "actualización" de posición se guarda como REUBICACIÓN automática
// por cada componente que baja (queda en el historial y no se reescriben movimientos pasados).
// claveTarima: "RACK r__NIVEL n__LADO__POS p" de donde salió el material. Nunca falla la SALIDA:
// regresa en cb la lista de cambios aplicados ([{ de, a, proyectos }]) o [] si no hubo.
function reacomodarApilado(claveTarima, idOperador, operador, cb) {
    const partes = String(claveTarima || '').split('__');
    if (partes.length !== 4) return cb([]);
    const [rK, nK, lK, pK] = partes;
    const origen = normalizarCoordenada(rK.replace(/^RACK\s*/, ''), nK.replace(/^NIVEL\s*/, ''), lK, pK.replace(/^POS\s*/, ''));
    const posLibre = Number(origen.p);
    if (!/^\d+$/.test(origen.r) || !Number.isInteger(posLibre) || posLibre < 1) return cb([]);

    cargarComponentesPorMovimiento((compsPorMov) => db.query(
        'SELECT * FROM movimientos ORDER BY fecha_hora ASC, 1 ASC', (err, filas) => {
        if (err) {
            console.error("Reacomodo de apilado: no se pudo leer el inventario:", err.message);
            return cb([]);
        }
        const inventario = calcularInventario(filas || [], compsPorMov);

        // Tarimas con piezas en la misma columna (mismo rack, nivel y lado), agrupadas por posición
        const porPos = new Map();
        const ocupadasTraslape = new Set();
        for (const [clave, item] of Object.entries(inventario)) {
            if (!(item.piezas > 0)) continue;
            const raw = clave.split('__').slice(-4);
            const c = normalizarCoordenada(raw[0].replace(/^RACK\s*/, ''), raw[1].replace(/^NIVEL\s*/, ''), raw[2], raw[3].replace(/^POS\s*/, ''));
            if (c.r !== origen.r || c.n !== origen.n) continue;
            if (c.l === origen.l) {
                if (!porPos.has(c.p)) porPos.set(c.p, []);
                porPos.get(c.p).push({ raw, item });
            } else if (ladosSeTraslapan(c.l, origen.l)) {
                ocupadasTraslape.add(c.p);
            }
        }

        // Si la posición todavía tiene piezas (salida parcial), la tarima sigue ahí: no se mueve nada
        if (porPos.has(String(posLibre))) return cb([]);

        const arriba = [...porPos.keys()]
            .filter(p => /^\d+$/.test(p) && Number(p) > posLibre)
            .sort((a, b) => Number(a) - Number(b));
        if (!arriba.length) return cb([]);

        const filasReub = [];
        const cambios = [];
        for (const p of arriba) {
            const nueva = Number(p) - 1;
            // Cada tarima baja un lugar. Si abajo hay otra (p. ej. una manga del otro lado), se detiene ahí.
            if (porPos.has(String(nueva)) || ocupadasTraslape.has(String(nueva))) break;
            porPos.set(String(nueva), porPos.get(p));
            porPos.delete(p);
            const grupo = porPos.get(String(nueva));
            grupo.forEach(({ raw, item }) => {
                const [rackT, nivelT, ladoT] = raw;
                const r = rackT.replace(/^RACK\s*/, '');
                const n = nivelT.replace(/^NIVEL\s*/, '');
                // La marca LLENO AL TOPE viaja con la tarima al bajar
                const ladoDest = /LLENO/i.test(item.ubicacion_destino || '') ? `${ladoT} ${MARCA_LLENO}` : ladoT;
                filasReub.push([
                    null, idOperador, 'REUBICACION', item.proyecto, item.piezas, item.fecha_proceso || null,
                    `Reacomodo automático de: RACK ${r}, Nivel: ${n}, Lado: ${ladoT}, Pos: ${p} [CLAVE ${raw.join('__')}]`,
                    `RACK ${r}, Nivel: ${n}, Lado: ${ladoDest}, Pos: ${nueva}`,
                    r, n, ladoDest, String(nueva),
                    'REACOMODO AUTOMÁTICO (SISTEMA)'
                ]);
            });
            cambios.push({ de: Number(p), a: nueva, proyectos: [...new Set(grupo.map(g => g.item.proyecto))] });
        }
        if (!filasReub.length) return cb([]);

        db.query(
            `INSERT INTO movimientos
            (id_material, id_operador, tipo_movimiento, proyecto, piezas, fecha_proceso, ubicacion_origen, ubicacion_destino, rack, nivel, lado, posicion, nombre_operador)
            VALUES ?`, [filasReub], (errIns) => {
            if (errIns) {
                console.error("Reacomodo de apilado: no se pudo guardar:", errIns.message);
                return cb([]);
            }
            console.log(` [KPA Apilado]: salida de ${operador} liberó Rack ${origen.r}, Nivel ${origen.n}, Lado ${origen.l}, Pos ${posLibre}. Bajan: ${cambios.map(c => `${c.de}->${c.a}`).join(', ')}`);
            cb(cambios);
        });
    }));
}

// Endpoints de la API
app.get('/api/materiales', conSesion, (req, res) => {
    try {
        if (!estaConectado || !db) {
            console.error("Base de datos no conectada en /api/materiales");
            return res.json([]);
        }

        const sql = `SELECT * FROM movimientos ORDER BY fecha_hora ASC, 1 ASC`;

        cargarComponentesPorMovimiento((compsPorMov) => db.query(sql, (err, filas) => {
            if (err) {
                console.error("Error al consultar movimientos:", err.message);
                return res.json([]);
            }

            if (!filas || filas.length === 0) return res.json([]);

            const inventarioMap = calcularInventario(filas, compsPorMov);

            // Solo mostramos las ubicaciones físicas que tengan piezas > 0.
            // clave_ubicacion ("RACK r__NIVEL n__LADO__POS p") deja al frontend agrupar los
            // componentes de una misma tarima física en una sola fila (solo presentación).
            let listaActiva = Object.entries(inventarioMap)
                .filter(([, item]) => item.piezas > 0)
                .map(([clave, item]) => ({ ...item, clave_ubicacion: clave.split('__').slice(-4).join('__') }));

            // Búsqueda por texto si el usuario escribe en el input
            const proyectoFiltro = req.query.proyecto ? req.query.proyecto.trim().toUpperCase() : null;
            if (proyectoFiltro) {
                listaActiva = listaActiva.filter(item => item.proyecto.includes(proyectoFiltro));
            }

            listaActiva.sort((a, b) => new Date(b.fecha_hora) - new Date(a.fecha_hora));
            res.json(listaActiva);
        }));
    } catch (error) {
        console.error("Excepción crítica en /api/materiales:", error);
        res.json([]);
    }
});

app.get('/api/historial', conSesion, (req, res) => {
    const sql = `SELECT * FROM movimientos ORDER BY fecha_hora DESC LIMIT 50`;
    if (!estaConectado || !db) return res.json([]);
    
    cargarComponentesPorMovimiento((compsPorMov) => db.query(sql, (err, filas) => {
        if (err) return res.json([]);
        res.json(filas.map(item => {
            const operadorDinamico = item.nombre_operador && item.nombre_operador.trim() !== '' 
                ? item.nombre_operador 
                : 'OPERADOR GENERAL';
            return {
                ...item,
                operador: operadorDinamico,
                personal: operadorDinamico,
                nombre_operador: operadorDinamico,
                componentes: compsPorMov[item.id_movimiento] || []
            };
        }));
    }));
});

// ===================== AVISOS A TELEGRAM =====================
// Envía un aviso al grupo en cada evento que cambia datos:
//   - Movimientos: ENTRADA, SALIDA (incluye tarima completa) y REUBICACIÓN.
//   - Eliminación de movimientos.
//   - Alta y baja de personal.
// Token y chat se leen SOLO de variables de entorno (TELEGRAM_TOKEN, TELEGRAM_CHAT_ID).
// Es "fire-and-forget": se llama después de responder al cliente, nunca bloquea
// ni retrasa la operación, y si falla solo se registra en el log.
const escaparHtml = (v) => String(v ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const normalizarTipo = (t) => String(t || '').toUpperCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();

let avisoTelegramSinConfig = false;
function enviarTelegram(texto) {
    try {
        const token = process.env.TELEGRAM_TOKEN;
        const chatId = process.env.TELEGRAM_CHAT_ID;
        if (!token || !chatId) {
            if (!avisoTelegramSinConfig) {
                console.log(' [KPA Telegram]: TELEGRAM_TOKEN o TELEGRAM_CHAT_ID no configurados; no se envían avisos.');
                avisoTelegramSinConfig = true;
            }
            return;
        }
        fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chat_id: chatId, text: String(texto).slice(0, 4000), parse_mode: 'HTML', disable_web_page_preview: true }),
            signal: AbortSignal.timeout(8000)
        })
            .then(async (r) => {
                if (!r.ok) console.error(` [KPA Telegram]: respuesta ${r.status}: ${(await r.text().catch(() => '')).slice(0, 200)}`);
            })
            .catch((err) => console.error(' [KPA Telegram]: no se pudo enviar el aviso:', err.message));
    } catch (err) {
        console.error(' [KPA Telegram]: error enviando el aviso:', err.message);
    }
}

// Corre el armado del mensaje protegido: un error aquí nunca afecta la operación.
const avisarTelegram = (armar) => {
    try {
        const texto = armar();
        if (texto) enviarTelegram(texto);
    } catch (err) {
        console.error(' [KPA Telegram]: error armando el aviso:', err.message);
    }
};

const lineasComponentes = (comps) => (Array.isArray(comps) && comps.length)
    ? comps.map(c => `  • ${escaparHtml(c.nombre)}: <b>${escaparHtml(c.piezas)}</b> pzs`).join('\n')
    : '  • —';

// Quita los prefijos internos ("Procedencia: ", "Retirado de: ", "Destino Externo: ") para que se lea limpio.
const ubicacionLegible = (txt) => String(txt || 'N/A')
    .replace(MARCA_CLAVE, '').replace(/^(Procedencia|Retirado de|Destino Externo):\s*/i, '').replace(/\bPRODUCCION\b/g, 'PRODUCCIÓN').trim() || 'N/A';

function textoMovimiento(mov) {
    const tipo = normalizarTipo(mov.tipo);
    const encabezados = {
        ENTRADA: '<b>ENTRADA</b>',
        SALIDA: '<b>SALIDA</b>',
        REUBICACION: '<b>REUBICACIÓN</b>'
    };
    if (!encabezados[tipo]) return null;

    const origen = escaparHtml(ubicacionLegible(mov.origen));
    const destino = escaparHtml(ubicacionLegible(mov.destino));
    let ubicacion;
    // Origen siempre como "De:"; el destino conserva su etiqueta según el tipo
    if (tipo === 'ENTRADA') ubicacion = [`<b>De:</b> ${origen}`, `<b>Ubicación:</b> ${destino}`];
    else if (tipo === 'SALIDA') ubicacion = [`<b>De:</b> ${origen}`, `<b>Destino:</b> ${destino}`];
    else ubicacion = [`<b>De:</b> ${origen}`, `<b>A:</b> ${destino}`];

    return [
        encabezados[tipo],
        `<b>Proyecto:</b> ${escaparHtml(mov.proyecto)}`,
        `<b>Componente(s):</b>`,
        lineasComponentes(mov.componentes),
        `<b>Cantidad total:</b> ${escaparHtml(mov.cantidad)} pzs`,
        `<b>Operador:</b> ${escaparHtml(mov.operador)}`,
        ...ubicacion
    ].join('\n');
}

function textoMovimientoEliminado(id, fila, comps, usuario) {
    const lineas = [
        '<b>MOVIMIENTO ELIMINADO</b>',
        `<b>ID:</b> #${escaparHtml(id)}`
    ];
    if (fila) {
        lineas.push(
            `<b>Tipo:</b> ${escaparHtml(fila.tipo_movimiento || 'N/A')}`,
            `<b>Proyecto:</b> ${escaparHtml(fila.proyecto || 'N/A')}`
        );
        if (comps && comps.length) lineas.push('<b>Componente(s):</b>', lineasComponentes(comps));
        lineas.push(
            `<b>Piezas:</b> ${escaparHtml(fila.piezas ?? 'N/A')}`,
            `<b>Registrado por:</b> ${escaparHtml(fila.nombre_operador || 'N/A')}`
        );
    }
    lineas.push(`<b>Eliminado por:</b> ${escaparHtml(usuario)}`);
    return lineas.join('\n');
}

function textoPersonal(accion, datos, usuario) {
    const titulos = { ALTA: '<b>NUEVO OPERADOR</b>', BAJA: '<b>OPERADOR ELIMINADO</b>', EDICION: '<b>OPERADOR EDITADO</b>' };
    const lineas = [titulos[accion] || titulos.BAJA];
    if (datos && datos.id != null) lineas.push(`<b>ID:</b> #${escaparHtml(datos.id)}`);
    lineas.push(`<b>Nombre:</b> ${escaparHtml((datos && datos.nombre) || 'N/A')}`);
    lineas.push(`<b>Rol:</b> ${escaparHtml((datos && datos.rol) || 'N/A')}`);
    if (datos && datos.turno) lineas.push(`<b>Turno:</b> ${escaparHtml(datos.turno)}`);
    if (accion === 'EDICION' && datos && datos.pinCambiado) lineas.push('<b>PIN:</b> actualizado');
    const verbos = { ALTA: 'Registrado', BAJA: 'Eliminado', EDICION: 'Editado' };
    lineas.push(`<b>${verbos[accion] || 'Eliminado'} por:</b> ${escaparHtml(usuario)}`);
    return lineas.join('\n');
}

// Busca un renglón por id_movimiento/id_operador o por id (las tablas viejas usan 'id'). Nunca falla: devuelve null.
function buscarFilaPorId(tabla, colPrincipal, id, cb) {
    db.query(`SELECT * FROM ${tabla} WHERE ${colPrincipal} = ? LIMIT 1`, [id], (e1, f1) => {
        if (!e1 && f1 && f1.length) return cb(f1[0]);
        db.query(`SELECT * FROM ${tabla} WHERE id = ? LIMIT 1`, [id], (e2, f2) => {
            cb(!e2 && f2 && f2.length ? f2[0] : null);
        });
    });
}

// Registro de movimientos con sanitización limpia (Paso 1) y seguridad
const MSG_ERROR_MOVIMIENTO = 'No se pudo guardar el movimiento. Intenta de nuevo; si sigue fallando, avisa al administrador.';
app.post('/api/movimientos', conSesion, (req, res) => {
    if (!db) {
        return res.status(500).json({ success: false, error: 'Base de datos no conectada' });
    }

    const data = req.body || {};
    const tipoMov = (data.tipo_movimiento || 'REGISTRO').toUpperCase();

    // Paso 6: una ENTRADA puede traer varios componentes en la misma tarima
    let componentesTarima = null;
    if (tipoMov === 'ENTRADA' && data.componentes !== undefined) {
        const { lista, error } = normalizarComponentes(data.componentes);
        if (error) return res.status(400).json({ success: false, error });
        componentesTarima = lista;
    }

    // SALIDA de tarima completa: trae un renglón por componente ({ proyecto: "BASE-COMPONENTE", piezas }).
    // Se guarda como N SALIDAS normales (una por componente) en un solo INSERT, sin tocar el esquema.
    let componentesSalida = null;
    // SALIDA de varios componentes de una tarima: llega igual que en la ENTRADA
    // ({ proyecto_base, componentes: [{ componente, piezas }] }) y se convierte al mismo formato.
    // No se modifica tarima_componentes (es el detalle histórico de la ENTRADA): el inventario se
    // recalcula con ENTRADAS - SALIDAS, así que cada SALIDA por componente resta solo de ese componente
    // en esa coordenada; un componente en 0 deja de aparecer y, si todos quedan en 0, la tarima también.
    // SALIDA y REUBICACIÓN sacan piezas de una tarima: comparten validación de origen y componentes
    const sacaDeTarima = tipoMov === 'SALIDA' || tipoMov === 'REUBICACION';
    if (sacaDeTarima && data.componentes !== undefined && data.componentes_salida === undefined) {
        const base = String(data.proyecto_base || '').toUpperCase().trim();
        if (!base) return res.status(400).json({ success: false, error: 'La salida de varios componentes necesita proyecto_base.' });
        if (!Array.isArray(data.componentes) || data.componentes.length === 0 || data.componentes.length > 20) {
            return res.status(400).json({ success: false, error: 'La salida debe traer entre 1 y 20 componentes.' });
        }
        // Se usa el proyecto exacto del inventario que manda el frontend (c.proyecto);
        // si no viene, se arma "BASE-COMPONENTE". Renglones del mismo componente se suman.
        const porProyecto = {};
        for (const c of data.componentes) {
            const nombre = String((c && c.componente) || '').toUpperCase().trim().slice(0, 60);
            const proy = String((c && c.proyecto) || (nombre ? `${base}-${nombre}` : '')).toUpperCase().trim().slice(0, 120);
            const pzas = Number(c && c.piezas);
            if (!proy) return res.status(400).json({ success: false, error: 'Cada componente necesita un nombre.' });
            if (!Number.isInteger(pzas) || pzas <= 0) return res.status(400).json({ success: false, error: `Piezas inválidas para ${nombre || proy}.` });
            porProyecto[proy] = porProyecto[proy] || { proyecto: proy, piezas: 0, componente: nombre };
            porProyecto[proy].piezas += pzas;
        }
        data.componentes_salida = Object.values(porProyecto);
    }
    if (sacaDeTarima && data.componentes_salida !== undefined) {
        const raw = data.componentes_salida;
        if (!Array.isArray(raw) || raw.length === 0 || raw.length > 20) {
            return res.status(400).json({ success: false, error: 'La salida de tarima completa debe traer entre 1 y 20 componentes.' });
        }
        componentesSalida = [];
        for (const c of raw) {
            const proy = String((c && c.proyecto) || '').toUpperCase().trim().slice(0, 120);
            const pzas = Number(c && c.piezas);
            if (!proy) return res.status(400).json({ success: false, error: 'Cada componente de la salida necesita su proyecto.' });
            if (!Number.isInteger(pzas) || pzas <= 0) return res.status(400).json({ success: false, error: `Piezas inválidas para ${proy}.` });
            const nombre = String((c && c.componente) || '').toUpperCase().trim().slice(0, 60);
            componentesSalida.push({ proyecto: proy, piezas: pzas, componente: nombre });
        }
    }

    // 1. VALIDACIÓN DE SEGURIDAD (Solo si viene un id_material explícito)
    const validarExistencia = (callback) => {
        if ((tipoMov === 'SALIDA' || tipoMov === 'REUBICACION') && (data.id_material || data.idMaterial)) {
            const idMatQuery = data.id_material || data.idMaterial;
            const sqlCheck = `SELECT tipo_movimiento FROM movimientos WHERE id_material = ? ORDER BY fecha_hora DESC LIMIT 1`;
            db.query(sqlCheck, [idMatQuery], (err, filas) => {
                if (err || filas.length === 0) {
                    return res.status(400).json({ success: false, error: 'Error: El material no existe en el inventario activo.' });
                }
                const ultimoMov = filas[0];
                if (ultimoMov.tipo_movimiento && ultimoMov.tipo_movimiento.toUpperCase() === 'SALIDA') {
                    return res.status(400).json({ success: false, error: 'Operación denegada: Este material ya fue dado de salida anteriormente.' });
                }
                callback();
            });
        } else {
            // El candado principal por Proyecto y Rack ya lo ejecuta el frontend
            callback();
        }
    };

    validarExistencia(() => {
        // 2. ORIGEN
        // La procedencia elegida manda: solo 'OTRO RACK WIP' lleva coordenada de rack.
        // PRODUCCIÓN, LOTE 6, PISO y TRAILER / EMBARQUES se guardan como "Procedencia: X",
        // aunque el navegador mande valores sobrantes de los selectores de rack (ocultos).
        const sinAcentos = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
        const procedenciaOrVal = String(data.procedencia_origen || data.origen || 'PRODUCCIÓN').toUpperCase().trim();
        const procedenciaClave = sinAcentos(procedenciaOrVal);
        let ubicacionOrigenVal = '';
        
        const rackOrigenRaw = (data.rack_origen || 'N/A').toString().toUpperCase().trim();
        const nivelOrigenRaw = (data.nivel_origen || 'N/A').toString().trim();
        const vieneDeRack = data.procedencia_origen
            ? procedenciaClave === 'OTRO RACK WIP'
            : (rackOrigenRaw !== 'N/A' && rackOrigenRaw !== '' && rackOrigenRaw !== 'PISO' && rackOrigenRaw !== 'LOTE 6');

        // SALIDA con la clave exacta de la tarima elegida: el origen sale de esa clave
        const claveTarimaSalida = sacaDeTarima ? normalizarClaveTarima(data.clave_ubicacion) : '';
        if (claveTarimaSalida) {
            const [rK, nK, lK, pK] = claveTarimaSalida.split('__');
            const r = rK.replace(/^RACK\s*/, '');
            if (r === 'LOTE 6' || r === 'PISO') {
                ubicacionOrigenVal = `Procedencia: ${r}`;
            } else {
                ubicacionOrigenVal = `Retirado de: RACK ${r}, Nivel: ${nK.replace(/^NIVEL\s*/, '')}, Lado: ${lK}, Pos: ${pK.replace(/^POS\s*/, '')}`;
            }
            // Si el texto no reproduce exactamente la clave, se guarda la clave al final para que
            // el inventario descuente de esa tarima y no de otra
            const claveTexto = generarClaveUbicacion('X', null, null, null, null, ubicacionOrigenVal).split('__').slice(1).join('__');
            if (claveTexto !== claveTarimaSalida) ubicacionOrigenVal += ` [CLAVE ${claveTarimaSalida}]`;
        } else if (vieneDeRack && rackOrigenRaw !== 'N/A' && rackOrigenRaw !== '') {
            const rackOrigenLimpio = rackOrigenRaw.replace(/^RACK\s*/i, '').replace(/^R/i, '').trim();
            const nivelOrigenLimpio = nivelOrigenRaw.replace(/^NIVEL\s*/i, '').replace(/^N/i, '').trim() || '1';
            const ladoOrigen = data.lado_origen || 'IZQUIERDO';
            const posOrigen = data.apilado_origen || '1';
            ubicacionOrigenVal = `Retirado de: RACK ${rackOrigenLimpio}, Nivel: ${nivelOrigenLimpio}, Lado: ${ladoOrigen}, Pos: ${posOrigen}`;
        } else if (!data.procedencia_origen && (rackOrigenRaw === 'PISO' || rackOrigenRaw === 'LOTE 6')) {
            ubicacionOrigenVal = `Procedencia: ${rackOrigenRaw}`;
        } else {
            ubicacionOrigenVal = `Procedencia: ${procedenciaOrVal}`;
        }

                // 3. DESTINO: Limpieza y blindaje para PISO y LOTE 6
        const rackDestinoRaw = (data.rack_destino || data.rackDestino || data.rack || 'N/A').toString().toUpperCase().trim();
        let rackDestinoFinal = rackDestinoRaw;
        let nivelDestinoFinal = (data.nivel_destino || data.nivelDestino || data.nivel || '1').toString().replace(/^NIVEL\s*/i, '').replace(/^N/i, '').trim();
        let ladoDestinoFinal = data.lado_destino || data.ladoDestino || data.lado || 'IZQUIERDO';
        let posDestinoFinal = data.apilado || data.posicion || data.pos || '1';

        // ENTRADA o REUBICACIÓN a rack: la posición apilada (1-5) es obligatoria,
        // y la posición de destino se valida (ocupada / lado con otras tarimas)
        const entradaARack = (tipoMov === 'ENTRADA' || tipoMov === 'REUBICACION') && !['PISO', 'LOTE 6', 'N/A', ''].includes(rackDestinoRaw);
        if (entradaARack) {
            const posTxt = String(data.apilado ?? data.posicion ?? data.pos ?? '').trim();
            const posNum = Number(posTxt);
            if (!/^\d+$/.test(posTxt) || posNum < 1 || posNum > MAX_POSICION_APILADA) {
                return res.status(400).json({
                    success: false,
                    error: 'POSICION_REQUERIDA',
                    detalle: `La posición apilada (1-${MAX_POSICION_APILADA}) es obligatoria para una ${tipoMov === 'REUBICACION' ? 'REUBICACIÓN' : 'ENTRADA'} a rack.`
                });
            }
            posDestinoFinal = String(posNum);

            // MANGA / MEDIA MANGA ocupa los dos lados de su posición: se detecta por el nombre del componente
            // que entra o que se mueve, sin preguntarle al operador. Solo el operador decide si la tarima deja el
            // lado "LLENO AL TOPE" (lado = "IZQUIERDO [LLENO AL TOPE]", como se guardaba antes), también en mangas;
            // sin la marca el lado admite más tarimas encima hasta las 5 posiciones.
            const nombresMovidos = componentesTarima
                ? componentesTarima.map(c => c.componente)
                : componentesSalida
                    ? componentesSalida.map(c => c.componente || c.proyecto)
                    : [data.proyecto];
            const ladoOrigenTarima = claveTarimaSalida ? claveTarimaSalida.split('__')[2] : '';
            const mueveTarimaCompleta = tipoMov === 'REUBICACION' && Array.isArray(data.componentes_salida) && data.componentes === undefined;
            const marcadoLleno = data.lleno_al_tope === true || /LLENO/i.test(String(ladoDestinoFinal));
            if (nombresMovidos.some(esComponenteManga) || (mueveTarimaCompleta && ladoOrigenTarima === 'AMBOS')) {
                ladoDestinoFinal = 'AMBOS' + (marcadoLleno ? ` ${MARCA_LLENO}` : '');
            } else {
                ladoDestinoFinal = (normalizarCoordenada('', '', ladoDestinoFinal, '').l || 'IZQUIERDO') + (marcadoLleno ? ` ${MARCA_LLENO}` : '');
            }
        }

        let ubicacionDestinoVal = '';
        
        if (tipoMov === 'SALIDA') {
            ubicacionDestinoVal = `Destino Externo: ${rackDestinoRaw}`;
            rackDestinoFinal = 'N/A'; 
            nivelDestinoFinal = 'N/A';
            ladoDestinoFinal = 'N/A';
            posDestinoFinal = '1';
        } else if (rackDestinoRaw === 'PISO' || rackDestinoRaw === 'LOTE 6') {
            // MAGIA: Guardamos 'PISO' o 'LOTE 6' exacto en la columna rack
            ubicacionDestinoVal = `${rackDestinoRaw} - Ref: ${data.lado || 'Estiba en suelo'}`;
            rackDestinoFinal = rackDestinoRaw;
            nivelDestinoFinal = 'SUELO';
            ladoDestinoFinal = 'SUELO';
            posDestinoFinal = '1';
        } else if (rackDestinoRaw !== 'N/A' && rackDestinoRaw !== '') {
            const rackLimpio = rackDestinoRaw.replace(/^RACK\s*/i, '').replace(/^R/i, '').trim();
            rackDestinoFinal = rackLimpio;
            ubicacionDestinoVal = `RACK ${rackLimpio}, Nivel: ${nivelDestinoFinal}, Lado: ${ladoDestinoFinal}, Pos: ${posDestinoFinal}`;
        } else {
            ubicacionDestinoVal = data.ubicacion_destino || 'N/A';
        }

        // El operador es siempre el de la sesión (no se acepta otro nombre desde el navegador)
        const nombreOperadorVal = req.sesionNombre;
        const idOperadorVal = req.sesionId || data.id_operador || data.idOperador || 1;
        const idMaterialVal = data.id_material || data.idMaterial || null;

        let fechaProcesoVal = data.fecha_proceso;
        if (!fechaProcesoVal || fechaProcesoVal.includes('1111') || fechaProcesoVal.length < 8) {
            fechaProcesoVal = null;
        }


        // ============ VALIDACIÓN DE UBICACIÓN (ENTRADA y REUBICACIÓN a rack) ============
        // En REUBICACIÓN, las piezas que se están moviendo se descuentan antes de revisar, para que
        // la tarima no choque consigo misma (p. ej. al moverla de la posición 1 a la 2 del mismo lado).
        // 1) Bloqueo duro: si Rack + Nivel + Lado + Posición ya tiene una tarima con piezas -> 409 POSICION_OCUPADA.
        //    No se puede saltar con confirmar_rack_ocupado.
        // 2) Aviso suave (el de antes): si el lado tiene OTRAS tarimas en otras posiciones -> 409 RACK_OCUPADO,
        //    el operador confirma y se reenvía con confirmar_rack_ocupado = true.
        // La ocupación sale del inventario vivo (calcularInventario), así que las tarimas que ya
        // salieron o se reubicaron no cuentan.
        const validarUbicacionEntrada = (cb) => {
            if (!entradaARack) return cb();
            const coord = normalizarCoordenada(rackDestinoFinal, nivelDestinoFinal, ladoDestinoFinal, posDestinoFinal);

            cargarComponentesPorMovimiento((compsPorMov) => db.query(
                'SELECT * FROM movimientos ORDER BY fecha_hora ASC, 1 ASC', (err, filas) => {
                if (err) {
                    console.error("Error validando ubicación:", err.message);
                    return res.status(500).json({ success: false, error: 'No se pudo verificar si la posición está libre. Intenta de nuevo.' });
                }
                const inventarioActual = calcularInventario(filas || [], compsPorMov);
                if (tipoMov === 'REUBICACION') {
                    renglonesConClave().forEach(r => {
                        if (inventarioActual[r.clave]) inventarioActual[r.clave].piezas -= r.piezas;
                    });
                }
                const enLado = tarimasEnLado(inventarioActual, coord);
                const enPosicion = enLado.filter(t => t.p === coord.p);
                const ubicTxt = `Rack ${coord.r}, Nivel ${coord.n}, Lado ${coord.l}`;

                // Lado lleno: una tarima marcada LLENO AL TOPE por el operador, o las 5 posiciones ocupadas.
                // Bloqueo duro: físicamente ya no cabe, no importa cuántas tarimas haya.
                const llenas = enLado.filter(tarimaLlenaLado);
                const posiciones = new Set(enLado.map(t => t.p));
                if (llenas.length || posiciones.size >= MAX_POSICION_APILADA) {
                    const proyectos = [...new Set((llenas.length ? llenas : enLado).map(t => t.proyecto))];
                    return res.status(409).json({
                        success: false,
                        error: 'LADO_LLENO',
                        detalle: llenas.length
                            ? `El ${ubicTxt} está lleno al tope (${proyectos.join(', ')}). Elige otro lado.`
                            : `El ${ubicTxt} ya tiene sus ${MAX_POSICION_APILADA} posiciones ocupadas. Elige otro lado.`,
                        rack: coord.r, nivel: coord.n, lado: coord.l, ocupada_por: proyectos
                    });
                }

                if (enPosicion.length > 0) {
                    const proyectos = [...new Set(enPosicion.map(t => t.proyecto))];
                    return res.status(409).json({
                        success: false,
                        error: 'POSICION_OCUPADA',
                        detalle: `La posición ${coord.p} (${ubicTxt}) ya está ocupada por ${proyectos.join(', ')}. Elige otra.`,
                        rack: coord.r, nivel: coord.n, lado: coord.l, posicion: coord.p, ocupada_por: proyectos
                    });
                }

                const posicionesOcupadas = [...new Set(enLado.map(t => t.p))];
                if (posicionesOcupadas.length > 0 && !data.confirmar_rack_ocupado) {
                    return res.status(409).json({
                        success: false,
                        error: 'RACK_OCUPADO',
                        detalle: `El ${ubicTxt} ya tiene ${posicionesOcupadas.length} tarima(s) en las posiciones ${posicionesOcupadas.join(', ')}.`,
                        rack: coord.r, nivel: coord.n, lado: coord.l, ocupados: posicionesOcupadas.length
                    });
                }
                cb();
            }));
        };

        const sqlInsert = `
            INSERT INTO movimientos 
            (id_material, id_operador, tipo_movimiento, proyecto, piezas, fecha_proceso, ubicacion_origen, ubicacion_destino, rack, nivel, lado, posicion, nombre_operador) 
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `;
        

        const proyectoVal = componentesTarima
            ? String(data.proyecto_base || data.proyecto || 'GENERAL').toUpperCase().trim()
            : (data.proyecto ? data.proyecto.toUpperCase().trim() : 'GENERAL');
        const piezasVal = componentesTarima
            ? componentesTarima.reduce((acc, c) => acc + c.piezas, 0)
            : (data.piezas || 0);
        const valoresInsert = [
            idMaterialVal,
            idOperadorVal,
            tipoMov,
            proyectoVal,
            piezasVal,
            fechaProcesoVal,
            ubicacionOrigenVal,
            ubicacionDestinoVal,
            rackDestinoFinal,
            nivelDestinoFinal,
            ladoDestinoFinal,
            posDestinoFinal,
            nombreOperadorVal
        ];

        // ============ VALIDACIÓN DE SALIDA (ubicación exacta) ============
        // La SALIDA descuenta EXACTAMENTE de la coordenada de origen (Rack + Nivel + Lado + Pos, o Lote 6 / Piso)
        // y del proyecto-componente indicado. Si en esa coordenada no hay ese material con piezas suficientes,
        // se rechaza en lugar de restar "del primero que encuentre".
        // Clave de inventario del origen de un componente (la tarima elegida, o la que describe el texto)
        const claveOrigenRenglon = (proy) => claveTarimaSalida
            ? `${proy}__${claveTarimaSalida}`
            : generarClaveUbicacion(proy, null, null, null, null, ubicacionOrigenVal);
        const renglonesConClave = () => (componentesSalida
            ? componentesSalida
            : [{ proyecto: proyectoVal, piezas: parseInt(piezasVal, 10) || 0 }]
        ).map(r => ({ ...r, clave: claveOrigenRenglon(r.proyecto) }));

        // También para REUBICACIÓN: no se puede mover lo que no está en el origen (antes creaba piezas de la nada)
        const validarStockSalida = (cb) => {
            if (!sacaDeTarima) return cb();
            if (!claveTarimaSalida && (rackOrigenRaw === 'N/A' || rackOrigenRaw === '')) {
                return res.status(400).json({
                    success: false,
                    error: 'UBICACION_ORIGEN_REQUERIDA',
                    detalle: 'Selecciona de qué ubicación exacta (Rack, Nivel, Lado o Lote 6 / Piso) se retira el material.'
                });
            }
            const renglones = componentesSalida
                ? componentesSalida
                : [{ proyecto: proyectoVal, piezas: parseInt(piezasVal, 10) || 0 }];
            if (renglones.some(r => !(r.piezas > 0))) {
                return res.status(400).json({ success: false, error: 'PIEZAS_INVALIDAS', detalle: 'La cantidad de piezas debe ser mayor a 0.' });
            }

            cargarComponentesPorMovimiento((compsPorMov) => db.query(
                'SELECT * FROM movimientos ORDER BY fecha_hora ASC, 1 ASC', (err, filas) => {
                if (err) {
                    console.error("Error validando salida:", err.message);
                    return res.status(500).json({ success: false, error: 'No se pudo verificar el stock de la ubicación. Intenta de nuevo.' });
                }
                // Stock vivo por componente = ENTRADAS (con su detalle de tarima_componentes) - SALIDAS - REUBICACIONES.
                // Con la clave exacta de la tarima se busca cada componente DENTRO de esa tarima.
                const inventario = calcularInventario(filas || [], compsPorMov);
                const pedido = {};
                renglones.forEach(r => {
                    const clave = claveOrigenRenglon(r.proyecto);
                    const base = String(data.proyecto_base || '').toUpperCase().trim();
                    const nombre = r.componente || (base && r.proyecto.startsWith(`${base}-`) ? r.proyecto.slice(base.length + 1) : r.proyecto);
                    pedido[clave] = pedido[clave] || { proyecto: r.proyecto, componente: nombre, piezas: 0 };
                    pedido[clave].piezas += r.piezas;
                });
                const origenTxt = ubicacionOrigenVal.replace(MARCA_CLAVE, '').replace(/^(Retirado de|Procedencia):\s*/i, '');
                // Se revisan todos los componentes y se avisa de cada uno que no alcance
                const faltantes = Object.entries(pedido)
                    .map(([clave, p]) => ({ ...p, disponibles: inventario[clave] ? Math.max(0, inventario[clave].piezas) : 0 }))
                    .filter(p => p.disponibles < p.piezas);
                if (faltantes.length) {
                    const lineas = faltantes.map(p => p.disponibles > 0
                        ? `${p.componente}: hay ${p.disponibles} pzas en esta tarima, pediste ${p.piezas}.`
                        : `${p.componente}: no hay piezas en esta tarima, pediste ${p.piezas}.`);
                    return res.status(409).json({
                        success: false,
                        error: 'STOCK_EN_UBICACION',
                        detalle: `Stock insuficiente en ${origenTxt}:\n${lineas.join('\n')}`,
                        faltantes: faltantes.map(p => ({ componente: p.componente, proyecto: p.proyecto, disponibles: p.disponibles, solicitadas: p.piezas })),
                        proyecto: faltantes[0].proyecto, disponibles: faltantes[0].disponibles, solicitadas: faltantes[0].piezas
                    });
                }
                cb();
            }));
        };

        // Datos para el aviso de Telegram (se envía solo después de guardar con éxito)
        const avisar = () => avisarTelegram(() => textoMovimiento({
            tipo: tipoMov,
            proyecto: componentesSalida
                ? (data.proyecto_base || componentesSalida[0].proyecto)
                : proyectoVal,
            componentes: componentesTarima
                ? componentesTarima.map(c => ({ nombre: c.componente, piezas: c.piezas }))
                : componentesSalida
                    ? componentesSalida.map(c => ({ nombre: c.proyecto, piezas: c.piezas }))
                    : [{ nombre: proyectoVal, piezas: piezasVal }],
            cantidad: componentesSalida
                ? componentesSalida.reduce((acc, c) => acc + c.piezas, 0)
                : piezasVal,
            operador: nombreOperadorVal,
            origen: ubicacionOrigenVal,
            destino: ubicacionDestinoVal
        }));

        // ============ VALIDACIÓN CONTRA LA RECETA (MASTER DE INGENIERÍA) ============
        // Cada componente debe existir en recetas_proyectos para su proyecto.
        // - ENTRADA: un componente fuera de la receta se rechaza siempre (400), así no entran nombres nuevos.
        // - SALIDA / REUBICACIÓN: solo mueven piezas que ya existen (validarStockSalida), así que no ensucian
        //   la BD; un componente fuera de la receta (stock viejo o mal capturado) necesita que el operador
        //   lo confirme (confirmar_fuera_receta), si no, también es 400.
        // - Proyecto sin receta importada: se permite (para no frenar la operación); el frontend avisa.
        // - Si la tabla de recetas no se puede leer, no se bloquea la operación.
        const validarReceta = (cb) => {
            const renglones = componentesTarima
                ? componentesTarima.map(c => ({ proyecto: `${proyectoVal}-${c.componente}`, base: proyectoVal, componente: c.componente }))
                : componentesSalida
                    ? componentesSalida.map(c => ({ proyecto: c.proyecto, base: String(data.proyecto_base || '').toUpperCase().trim(), componente: c.componente }))
                    : [{ proyecto: proyectoVal, base: String(data.proyecto_base || '').toUpperCase().trim(), componente: '' }];
            componentesFueraDeReceta(renglones, (fuera) => {
                if (!fuera.length) return cb();
                const detalle = fuera.map(f => `El componente ${f.componente} no pertenece al proyecto ${f.proyecto} según el Master de Ingeniería.`).join('\n');
                const confirmable = sacaDeTarima;
                if (confirmable && data.confirmar_fuera_receta === true) {
                    console.log(` [KPA Recetas]: ${tipoMov} confirmado fuera de receta por ${nombreOperadorVal}: ${fuera.map(f => `${f.proyecto}-${f.componente}`).join(', ')}`);
                    return cb();
                }
                return res.status(400).json({
                    success: false,
                    error: 'COMPONENTE_FUERA_RECETA',
                    detalle,
                    confirmable,
                    componentes: fuera
                });
            });
        };

        // Después de guardar una SALIDA de rack: si la posición quedó vacía, bajan las tarimas de arriba
        const reacomodarSiSalida = (cb) => {
            if (tipoMov !== 'SALIDA') return cb([]);
            const claveTexto = ubicacionOrigenVal.match(MARCA_CLAVE)
                ? ''
                : generarClaveUbicacion('X', null, null, null, null, ubicacionOrigenVal).split('__').slice(1).join('__');
            const clave = claveTarimaSalida || normalizarClaveTarima(claveTexto);
            if (!clave) return cb([]);
            reacomodarApilado(clave, idOperadorVal, nombreOperadorVal, cb);
        };

        validarReceta(() => validarUbicacionEntrada(() => validarStockSalida(() => {
            if (componentesSalida) {
                // Mismo renglón que una SALIDA normal, cambiando solo proyecto y piezas por componente
                const filasSalida = componentesSalida.map(c => {
                    const v = valoresInsert.slice();
                    v[3] = c.proyecto;
                    v[4] = c.piezas;
                    return v;
                });
                const sqlMulti = sqlInsert.replace(/VALUES\s*\([^)]*\)/, 'VALUES ?');
                return db.query(sqlMulti, [filasSalida], (err, resultado) => {
                    if (err) {
                        console.error("Error al registrar salida de tarima:", err.message);
                        return res.status(500).json({ success: false, error: MSG_ERROR_MOVIMIENTO });
                    }
                    reacomodarSiSalida((reacomodo) => {
                        res.json({ success: true, id: resultado.insertId, renglones: filasSalida.length, reacomodo });
                        avisar();
                    });
                });
            }
            if (!componentesTarima) {
                return db.query(sqlInsert, valoresInsert, (err, resultado) => {
                    if (err) {
                        console.error("Error al insertar en BD:", err.message);
                        return res.status(500).json({ success: false, error: MSG_ERROR_MOVIMIENTO });
                    }
                    reacomodarSiSalida((reacomodo) => {
                        res.json({ success: true, id: resultado.insertId, reacomodo });
                        avisar();
                    });
                });
            }

            // Tarima con componentes: movimiento + detalle en una sola transacción
            db.getConnection((errCon, con) => {
                if (errCon) { console.error("Error al guardar tarima:", errCon.message); return res.status(500).json({ success: false, error: MSG_ERROR_MOVIMIENTO }); }
                const fallar = (err) => con.rollback(() => {
                    con.release();
                    console.error("Error al guardar tarima:", err.message);
                    res.status(500).json({ success: false, error: MSG_ERROR_MOVIMIENTO });
                });

                con.beginTransaction((errTx) => {
                    if (errTx) { con.release(); console.error("Error al guardar tarima:", errTx.message); return res.status(500).json({ success: false, error: MSG_ERROR_MOVIMIENTO }); }
                    con.query(sqlInsert, valoresInsert, (errMov, resultado) => {
                        if (errMov) return fallar(errMov);
                        const idMov = resultado.insertId;
                        const filasComp = componentesTarima.map(c => [idMov, proyectoVal, c.componente, c.piezas]);
                        con.query("INSERT INTO tarima_componentes (id_movimiento, proyecto_base, componente, piezas) VALUES ?", [filasComp], (errComp) => {
                            if (errComp) return fallar(errComp);
                            con.commit((errCommit) => {
                                if (errCommit) return fallar(errCommit);
                                con.release();
                                res.json({ success: true, id: idMov, componentes: componentesTarima, piezas: piezasVal });
                                avisar();
                            });
                        });
                    });
                });
            });
        })));
    });
});

// Regresa los renglones cuyo componente no está en la receta de su proyecto.
// renglones: [{ proyecto: "BASE-COMPONENTE", base?, componente? }]. Proyectos sin receta no se reportan.
function componentesFueraDeReceta(renglones, cb) {
    db.query("SELECT proyecto, componente FROM recetas_proyectos", (err, filas) => {
        if (err) {
            if (err.code !== 'ER_NO_SUCH_TABLE') console.log("Nota validación de receta:", err.message);
            return cb([]);
        }
        const recetas = new Map();
        (filas || []).forEach(f => {
            if (!recetas.has(f.proyecto)) recetas.set(f.proyecto, new Set());
            recetas.get(f.proyecto).add(f.componente);
        });
        const norm = (v) => String(v == null ? '' : v).replace(/['"]/g, '').replace(/\s+/g, ' ').trim().toUpperCase();
        const fuera = [];
        const vistos = new Set();
        renglones.forEach(r => {
            const completo = norm(r.proyecto);
            let base = norm(r.base);
            if (!(base && recetas.has(base) && (completo === base || completo.startsWith(`${base}-`)))) {
                // Proyecto con receta más largo que coincide ("EXP00276-REJILLA A" -> "EXP00276")
                base = '';
                for (const p of recetas.keys()) {
                    if (p.length > base.length && (completo === p || completo.startsWith(`${p}-`))) base = p;
                }
            }
            if (!base) return; // Proyecto sin receta: se permite
            const componente = norm(r.componente) || completo.slice(base.length + 1).trim();
            if (!componente) return; // Sin componente (proyecto completo): nada que validar
            if (recetas.get(base).has(componente)) return;
            const llave = `${base}|${componente}`;
            if (vistos.has(llave)) return;
            vistos.add(llave);
            fuera.push({ proyecto: base, componente });
        });
        cb(fuera);
    });
}

app.get('/api/personal', (req, res) => {
    const operadoresCompletos = [
        { id_operador: 1, rol: 'ADMIN', nombre: 'ALEXIS GARCIA', turno: 'MATUTINO' },
        { id_operador: 2, rol: 'ADMIN', nombre: 'LIZETH FRANCO', turno: 'MATUTINO' },
        { id_operador: 3, rol: 'MONTACARGUISTA', nombre: 'CRISTIAN RAMIREZ', turno: 'MATUTINO' },
        { id_operador: 4, rol: 'MONTACARGUISTA', nombre: 'MARCOS BASILIO', turno: 'MATUTINO' },
        { id_operador: 5, rol: 'MONTACARGUISTA', nombre: 'PABLO MENDOZA', turno: 'MATUTINO' },
        { id_operador: 6, rol: 'MONTACARGUISTA', nombre: 'ISABEL BALDERAS', turno: 'MATUTINO' },
        { id_operador: 7, rol: 'MONTACARGUISTA', nombre: 'JOAQUIN SUAREZ', turno: 'MATUTINO' },
        { id_operador: 8, rol: 'MONTACARGUISTA', nombre: 'JUAN SANCHEZ', turno: 'MATUTINO' },
        { id_operador: 9, rol: 'MONTACARGUISTA', nombre: 'RICARDO MORENO', turno: 'MATUTINO' },
        { id_operador: 10, rol: 'LIDER', nombre: 'JOEL RIVERA', turno: 'MATUTINO' },
        { id_operador: 11, rol: 'LIDER', nombre: 'CAROLINA ROMERO', turno: 'MATUTINO' },
        { id_operador: 12, rol: 'LIDER', nombre: 'MAGDALENA ROMERO', turno: 'MATUTINO' },
        { id_operador: 13, rol: 'LIDER', nombre: 'KAREN AGUILLON', turno: 'MATUTINO' }
    ];

    const sqlPers = "SELECT * FROM operadores";
    
    if (!estaConectado || !db) {
        return res.json(operadoresCompletos);
    }

    db.query(sqlPers, (error, filas) => {
        if (error || !filas || filas.length === 0) {
            return res.json(operadoresCompletos);
        }
        
        // Los PIN solo viajan al Admin 1 (token válido y, en esta misma lista, rol ADMIN vigente).
        // Al resto (incluida la pantalla de login) se le manda la lista sin PIN: el login se valida en el servidor.
        const sesion = tokenDeSolicitud(req);
        const verPines = !!sesion && sesion.rol === 'ADMIN' && esSuperAdmin(sesion.nombre) && filas.some(op =>
            normalizarNombre(op.nombre || op.nombre_operador) === sesion.nombre && String(op.rol || op.tipo || '').toUpperCase().trim() === 'ADMIN');

        const operadoresMapeados = filas.map(op => ({
            id_operador: op.id_operador || op.id || 1,
            rol: (op.rol || op.tipo || 'MONTACARGUISTA').toUpperCase(),
            nombre: (op.nombre || op.nombre_operador || 'OPERADOR').toUpperCase(),
            turno: op.turno || 'MATUTINO',
            ...(verPines ? { pin: op.pin || op.password || '' } : {}),
            last_seen: op.last_seen || null
        }));

        // Le dice al frontend que la lista es la real (no la de respaldo) para validar sesiones guardadas
        res.set('X-Personal-Origen', 'bd');
        res.json(operadoresMapeados);
    });
});

// Heartbeat: el frontend lo llama cada 45s
app.post('/api/personal/heartbeat', conSesion, (req, res) => {
    const nombre = req.sesionNombre;
    // 1. Coincidencia exacta ignorando espacios sobrantes en la BD
    db.query("UPDATE operadores SET last_seen = NOW() WHERE UPPER(TRIM(nombre)) = ?", [nombre], (err, r) => {
        if (err) {
            console.error("heartbeat error:", err.message);
            return res.json({ ok: false });
        }
        if (r && r.affectedRows > 0) return res.json({ ok: true });
        // 2. Respaldo: nombres con espacios dobles internos en la BD
        db.query("UPDATE operadores SET last_seen = NOW() WHERE UPPER(TRIM(nombre)) LIKE ?",
            [`%${nombre.split(' ').join('%')}%`], (err2, r2) => {
            if (err2) console.error("heartbeat error:", err2.message);
            res.json({ ok: !err2 && !!r2 && r2.affectedRows > 0 });
        });
    });
});


// Lista de en línea: quienes pingearon en los últimos 2 minutos
app.get('/api/personal/online', conSesion, (req, res) => {
    if (!db) return res.json([]);
    // SELECT * para no depender de si la columna se llama 'id' o 'id_operador'
    const sql = `
        SELECT *, UPPER(TRIM(nombre)) AS nombre_limpio
        FROM operadores
        WHERE last_seen IS NOT NULL
          AND last_seen >= (NOW() - INTERVAL 2 MINUTE)
        ORDER BY last_seen DESC
    `;
    db.query(sql, (err, filas) => {
        if (err) {
            console.error("online error:", err.message);
            return res.json([]);
        }
        res.json((filas || []).map(op => ({
            id: op.id_operador || op.id || null,
            nombre: normalizarNombre(op.nombre_limpio || op.nombre),
            rol: op.rol || '',
            turno: op.turno || '',
            last_seen: op.last_seen
        })));
    });
});

// Mismas reglas para el alta y la edición: 4 a 15 caracteres, solo letras y números
const validarPin = (pin) => (!/^[A-Z0-9]{4,15}$/.test(pin)
    ? 'El PIN debe tener de 4 a 15 caracteres, solo letras y números (sin espacios).' : null);
const MSG_ERROR_PERSONAL = 'No se pudo registrar al operador. Revisa que el nombre no esté repetido e intenta de nuevo.';
app.post('/api/personal', soloAdmin, (req, res) => {
    const { rol, nombre, turno, pin } = req.body || {};
    if (!nombre || !rol) {
        return res.status(400).json({ error: 'Faltan datos obligatorios (nombre o rol)' });
    }

    const nombreLimpio = normalizarNombre(nombre);
    if (nombreLimpio.length < 3 || nombreLimpio.length > 60 || !/^[A-ZÁÉÍÓÚÜÑ ]+$/.test(nombreLimpio)) {
        return res.status(400).json({ error: 'El nombre solo puede llevar letras y espacios (3 a 60 caracteres)' });
    }
    if (esSuperAdmin(nombreLimpio)) return res.status(400).json({ error: 'Ese nombre está reservado para el Admin 1' });

    // 1. Normaliza el rol para que no truene si la BD espera 'ADMIN'
    let rolLimpio = rol.toUpperCase().trim();
    if (rolLimpio.includes('ADMIN')) rolLimpio = 'ADMIN';
    else if (rolLimpio.includes('LIDER')) rolLimpio = 'LIDER';
    else if (rolLimpio.includes('MONTA')) rolLimpio = 'MONTACARGUISTA';
    else if (rolLimpio.includes('PRODUC')) rolLimpio = 'PRODUCCION';

    if (!ROLES_TODOS.includes(rolLimpio)) {
        return res.status(400).json({ error: 'Rol no válido. Usa ADMIN, LIDER, MONTACARGUISTA o PRODUCCION' });
    }
    // Dar de alta a otro administrador es solo del Admin 1 (igual que borrarlo o editarlo)
    if (rolLimpio === 'ADMIN' && !esSuperAdmin(req.sesionNombre)) {
        return res.status(403).json({ error: 'Solo el Admin 1 puede registrar a otro administrador.' });
    }

    // 2. Normaliza el turno a palabra corta ('MATUTINO') para que no desborde la columna
    const turnoStr = (turno || '').toUpperCase();
    const turnoLimpio = turnoStr.includes('2') || turnoStr.includes('VESP') ? 'VESPERTINO'
                      : turnoStr.includes('3') || turnoStr.includes('NOCT') ? 'NOCTURNO'
                      : 'MATUTINO';

    // PIN obligatorio (ya no se usa el nombre ni el apellido como respaldo)
    const pinLimpio = String(pin == null ? '' : pin).trim().toUpperCase();
    const errorPin = validarPin(pinLimpio);
    if (errorPin) return res.status(400).json({ error: errorPin });

    // Aviso a Telegram (nunca incluye el PIN)
    const registradoPor = usuarioDeSesion(req);
    const avisarAlta = (idNuevo) => avisarTelegram(() => textoPersonal('ALTA',
        { id: idNuevo || null, nombre: nombreLimpio, rol: rolLimpio, turno: turnoLimpio }, registradoPor));

    // 3. Inspecciona las columnas reales de la tabla 'operadores' en Clever Cloud
    db.query("DESCRIBE operadores", (errDesc, cols) => {
        if (errDesc || !cols || cols.length === 0) {
            console.error("Error al inspeccionar operadores:", errDesc?.message);
            // Intento directo si falla el describe
            const sql = "INSERT INTO operadores (nombre, rol, turno, pin) VALUES (?, ?, ?, ?)";
            return db.query(sql, [nombreLimpio, rolLimpio, turnoLimpio, pinLimpio], (e, r) => {
                if (e) {
                    console.error("Error al registrar operador en BD:", e.message);
                    return res.status(500).json({ error: MSG_ERROR_PERSONAL });
                }
                invalidarCacheRoles();
                res.json({ success: true, id: r.insertId, pin: pinLimpio });
                avisarAlta(r.insertId);
            });
        }

        const colMap = {};
        cols.forEach(c => colMap[c.Field.toLowerCase()] = c.Field);

        const campos = [];
        const valores = [];

                // Columna de Nombre (detecta si es 'nombre' o 'nombre_operador')
        if (colMap['nombre']) { campos.push(colMap['nombre']); valores.push(nombreLimpio); }
        else if (colMap['nombre_operador']) { campos.push(colMap['nombre_operador']); valores.push(nombreLimpio); }

        // Columna de Rol (detecta si es 'rol' o 'tipo')
        if (colMap['rol']) { campos.push(colMap['rol']); valores.push(rolLimpio); }
        else if (colMap['tipo']) { campos.push(colMap['tipo']); valores.push(rolLimpio); }

        // Columna de Turno
        if (colMap['turno']) { campos.push(colMap['turno']); valores.push(turnoLimpio); }

        let columnaPin = 'pin';
        if (colMap['pin']) columnaPin = colMap['pin'];
        else if (colMap['password']) columnaPin = colMap['password'];
        else if (colMap['clave']) columnaPin = colMap['clave'];
        else if (colMap['pin_acceso']) columnaPin = colMap['pin_acceso'];
        else if (colMap['pass']) columnaPin = colMap['pass'];
        
        campos.push(columnaPin); 
        valores.push(pinLimpio);

        // Verifica si la llave primaria tiene o no AUTO_INCREMENT
        const colId = colMap['id_operador'] || colMap['id'];
        const idColObj = cols.find(c => c.Field.toLowerCase() === 'id_operador' || c.Field.toLowerCase() === 'id');
        const esAutoInc = idColObj && (idColObj.Extra || '').toLowerCase().includes('auto_increment');

        const ejecutarInsercion = (camposFinales, valoresFinales) => {
            const placeholders = camposFinales.map(() => '?').join(', ');
            const sqlInsert = `INSERT INTO operadores (${camposFinales.join(', ')}) VALUES (${placeholders})`;
            db.query(sqlInsert, valoresFinales, (errInsert, resInsert) => {
                if (errInsert) {
                    console.error("Error al registrar operador en BD:", errInsert.message);
                    return res.status(500).json({ error: MSG_ERROR_PERSONAL });
                }
                invalidarCacheRoles();
                res.json({ success: true, id: resInsert.insertId, pin: pinLimpio });
                avisarAlta(resInsert.insertId);
            });
        };

        if (colId && !esAutoInc) {
            // Si la tabla no tiene autoincrement, calcula el siguiente ID manualmente
            db.query(`SELECT COALESCE(MAX(${colId}), 0) + 1 AS siguienteId FROM operadores`, (errMax, filasMax) => {
                const nextId = (filasMax && filasMax[0] && filasMax[0].siguienteId) ? filasMax[0].siguienteId : 100;
                campos.unshift(colId);
                valores.unshift(nextId);
                ejecutarInsercion(campos, valores);
            });
        } else {
            ejecutarInsercion(campos, valores);
        }
    });
});


app.delete('/api/personal/:id', soloAdmin, (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'ID no válido' });
    const usuario = usuarioDeSesion(req);

    // Se lee el operador antes de borrarlo para poder avisar quién era
    buscarFilaPorId('operadores', 'id_operador', id, (fila) => {
    const nombreFila = fila ? normalizarNombre(fila.nombre || fila.nombre_operador) : '';
    const rolFila = fila ? String(fila.rol || fila.tipo || '').toUpperCase().trim() : '';
    // Al Admin 1 (administrador principal) nadie lo borra
    if (fila && esSuperAdmin(nombreFila)) {
        return res.status(403).json({ error: 'El Admin 1 no se puede eliminar.' });
    }
    // A otro administrador solo lo borra el Admin 1 (token firmado + rol ADMIN vigente, ya validados)
    if (rolFila === 'ADMIN' && !esSuperAdmin(req.sesionNombre)) {
        return res.status(403).json({ error: 'Solo el Admin 1 puede eliminar a otro administrador.' });
    }
    if (!fila) return res.status(404).json({ error: 'No se encontró al operador.' });
    borrar();

    function borrar() {
    const avisar = () => { invalidarCacheRoles(); avisarTelegram(() => textoPersonal('BAJA', {
        id,
        nombre: fila ? (fila.nombre || fila.nombre_operador) : null,
        rol: fila ? (fila.rol || fila.tipo) : null,
        turno: fila ? fila.turno : null
    }, usuario)); };

    // 1. Intenta borrar por id_operador
    db.query("DELETE FROM operadores WHERE id_operador = ?", [id], (err1, res1) => {
        if (!err1 && res1 && res1.affectedRows > 0) {
            res.json({ success: true, message: `Operador #${id} eliminado` });
            return avisar();
        }

        // 2. Si no encontró o la columna se llama 'id', prueba por id
        db.query("DELETE FROM operadores WHERE id = ?", [id], (err2, res2) => {
            if (!err2 && res2 && res2.affectedRows > 0) {
                res.json({ success: true, message: `Operador #${id} eliminado` });
                return avisar();
            }

            // ER_BAD_FIELD_ERROR = la tabla no tiene columna 'id' (solo id_operador): no es un error real
            const errReal = [err1, err2].find(e => e && e.code !== 'ER_BAD_FIELD_ERROR');
            if (errReal) console.error("Error al eliminar operador:", errReal.message);
            return res.status(errReal ? 500 : 404).json({ error: errReal ? 'No se pudo eliminar al operador. Intenta de nuevo.' : 'No se encontró al operador.' });
        });
    });
    }
    });
});


app.delete('/api/movimientos/:id', soloAdmin, (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'ID no válido' });
    const usuario = usuarioDeSesion(req);

    // Se lee el movimiento (y sus componentes) antes de borrarlo para poder avisar qué era
    buscarFilaPorId('movimientos', 'id_movimiento', id, (fila) => {
    db.query("SELECT componente, piezas FROM tarima_componentes WHERE id_movimiento = ? ORDER BY id_componente ASC", [id], (errC, filasC) => {
    const comps = (!errC && filasC) ? filasC.map(c => ({ nombre: c.componente, piezas: c.piezas })) : [];
    const avisar = () => avisarTelegram(() => textoMovimientoEliminado(id, fila, comps, usuario));

    // 1. Intenta borrar por id_movimiento
    db.query("DELETE FROM movimientos WHERE id_movimiento = ?", [id], (err1, res1) => {
        if (!err1 && res1 && res1.affectedRows > 0) {
            res.json({ success: true, message: `Movimiento #${id} eliminado` });
            return avisar();
        }

        // 2. Si no encontró o la columna se llama 'id', prueba por id
        db.query("DELETE FROM movimientos WHERE id = ?", [id], (err2, res2) => {
            if (!err2 && res2 && res2.affectedRows > 0) {
                res.json({ success: true, message: `Movimiento #${id} eliminado` });
                return avisar();
            }

            // El detalle técnico de MySQL solo va al log del servidor
            const errReal = [err1, err2].find(e => e && e.code !== 'ER_BAD_FIELD_ERROR');
            if (errReal) console.error("Error al eliminar movimiento:", errReal.message);
            return res.status(errReal ? 500 : 404).json({ error: errReal ? 'No se pudo eliminar el movimiento. Intenta de nuevo.' : `No se encontró el movimiento #${id}.` });
        });
    });});
    });
});
// Autocompletado del buscador de proyecto (Operación WIP).
// Lee el catálogo de recetas_proyectos (lo que el ADMIN importó del Master Ingeniería), ya no
// proyectosMaster.json. Lo usan todos los operadores, por eso no pide ADMIN.
// Un proyecto que no está en el catálogo simplemente no sale en la lista: se puede escribir a mano.
const CACHE_SUGERENCIAS_MS = 60 * 1000;
let cacheSugerencias = { datos: null, hasta: 0, pendiente: null };
function invalidarCatalogoSugerencias() { cacheSugerencias = { datos: null, hasta: 0, pendiente: null }; }

function cargarCatalogoSugerencias() {
    if (cacheSugerencias.datos && Date.now() < cacheSugerencias.hasta) return Promise.resolve(cacheSugerencias.datos);
    if (cacheSugerencias.pendiente) return cacheSugerencias.pendiente;
    const actual = cacheSugerencias;
    actual.pendiente = new Promise((resolve) => {
        db.query("SELECT proyecto, componente, nombre_producto FROM recetas_proyectos ORDER BY id", (err, filas) => {
            actual.pendiente = null;
            if (err) {
                console.log(" [KPA Sugerencias]", err.message);
                return resolve(actual.datos || []); // sin BD: lista vacía (o la última buena), nunca error
            }
            const porProyecto = new Map(); // conserva el orden del Excel
            for (const f of filas || []) {
                let p = porProyecto.get(f.proyecto);
                if (!p) porProyecto.set(f.proyecto, p = { id: f.proyecto, desc: null, componentes: [] });
                if (!p.desc && f.nombre_producto) p.desc = f.nombre_producto;
                p.componentes.push(f.componente);
            }
            const datos = [...porProyecto.values()].map(p => ({ id: p.id, desc: p.desc || p.id, comp: p.componentes.join(', ') || 'GENERAL' }));
            if (cacheSugerencias === actual) { actual.datos = datos; actual.hasta = Date.now() + CACHE_SUGERENCIAS_MS; }
            resolve(datos);
        });
    });
    return actual.pendiente;
}

app.get('/api/sugerencias', conSesion, async (req, res) => {
    const q = (req.query.q || '').toUpperCase().trim();
    if (!q || q.length < 1) return res.json([]);

    const qNum = q.replace(/^EXP0*/i, '').trim();
    const catalogo = await cargarCatalogoSugerencias();

    const filtrados = catalogo.filter(item => {
        const idSinEXP = (item.id || '').replace(/^EXP0*/i, '');
        return (item.id && item.id.toUpperCase().includes(q)) ||
               (item.desc && item.desc.toUpperCase().includes(q)) ||
               (item.comp && item.comp.toUpperCase().includes(q)) ||
               (qNum && idSinEXP.includes(qNum));
    });

    const respuesta = filtrados.slice(0, 10).map(item => ({
        id: item.id,
        id_proyecto: item.id,
        desc: item.desc,
        nombre_producto: `${item.desc} [${item.comp}]`,
        componentes: item.comp.split(', ')
    }));

    res.json(respuesta);
});
// =====================================================================
// LOG DE SUGERENCIAS IA (datos para un futuro modelo de predicción)
// Ninguna de estas rutas forma parte de guardar un movimiento: si fallan,
// la ENTRADA/REUBICACIÓN sigue funcionando igual.
// =====================================================================
const RECHAZOS_PARA_EXCLUIR_RACK = 5; // "más de 5 veces" => a partir del 6º rechazo
const textoCorto = (v, max) => (v === undefined || v === null || v === '') ? null : String(v).trim().toUpperCase().slice(0, max);

// 1) Clic en "Sugerir": guarda lo que propuso la IA
app.post('/api/sugerencias-ia/log', conSesion, (req, res) => {
    const b = req.body || {};
    const proyecto = textoCorto(b.id_proyecto, 100);
    const rack = textoCorto(b.rack_sugerido, 20);
    if (!proyecto || !rack) return res.status(400).json({ success: false, error: 'Faltan id_proyecto o rack_sugerido' });
    const nivel = textoCorto(b.nivel_sugerido, 20);
    const lado = textoCorto(b.lado_sugerido, 20);
    const ubicacion = textoCorto(b.ubicacion_sugerida, 150) || `RACK ${rack}${nivel ? ` | NIVEL ${nivel}` : ''}${lado ? ` | ${lado}` : ''}`;
    const cantidad = Math.max(0, parseInt(b.cantidad, 10) || 0);
    db.query(
        `INSERT INTO sugerencias_ia_log (id_proyecto, cantidad, operador, rack_sugerido, nivel_sugerido, lado_sugerido, ubicacion_sugerida)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [proyecto, cantidad, req.sesionNombre.slice(0, 100), rack, nivel, lado, ubicacion],
        (err, r) => {
            if (err) {
                console.error("Error al registrar sugerencia IA:", err.message);
                return res.status(500).json({ success: false, error: 'No se pudo registrar la sugerencia.' });
            }
            res.json({ success: true, id_sugerencia: r.insertId });
        }
    );
});

// 2) Al guardar el movimiento: ubicación final y si se aceptó la sugerencia.
//    Aceptada = el operador dejó el mismo rack, nivel y lado que propuso la IA.
app.put('/api/sugerencias-ia/log/:id', conSesion, (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ success: false, error: 'id inválido' });
    const b = req.body || {};
    const rackF = textoCorto(b.rack_final, 20);
    if (!rackF) return res.status(400).json({ success: false, error: 'Falta rack_final' });
    const nivelF = textoCorto(b.nivel_final, 20);
    const ladoF = textoCorto(b.lado_final, 40);
    const ubicF = textoCorto(b.ubicacion_final, 150) || `${/^\d+$/.test(rackF) ? 'RACK ' : ''}${rackF}${nivelF ? ` | NIVEL ${nivelF}` : ''}${ladoF ? ` | ${ladoF}` : ''}`;
    const idMov = parseInt(b.id_movimiento, 10) || null;

    db.query("SELECT rack_sugerido, nivel_sugerido, lado_sugerido FROM sugerencias_ia_log WHERE id_sugerencia = ?", [id], (errSel, filas) => {
        if (errSel) { console.error("Error al leer sugerencia IA:", errSel.message); return res.status(500).json({ success: false, error: 'No se pudo actualizar la sugerencia.' }); }
        if (!filas || !filas.length) return res.status(404).json({ success: false, error: 'Sugerencia no encontrada' });
        const s = filas[0];
        const igual = (a, c) => String(a || '').toUpperCase() === String(c || '').toUpperCase();
        // "AMBOS (IZQ Y DER...)" cubre el lado sugerido, así que también cuenta como aceptada
        const ladoCoincide = igual(s.lado_sugerido, ladoF) || (ladoF || '').startsWith('AMBOS');
        const aceptada = igual(s.rack_sugerido, rackF) && igual(s.nivel_sugerido, nivelF) && ladoCoincide ? 1 : 0;
        db.query(
            `UPDATE sugerencias_ia_log
                SET rack_final = ?, nivel_final = ?, lado_final = ?, ubicacion_final = ?, aceptada = ?, id_movimiento = ?, resuelto_en = NOW()
              WHERE id_sugerencia = ?`,
            [rackF, nivelF, ladoF, ubicF, aceptada, idMov, id],
            (errUpd) => {
                if (errUpd) { console.error("Error al actualizar sugerencia IA:", errUpd.message); return res.status(500).json({ success: false, error: 'No se pudo actualizar la sugerencia.' }); }
                res.json({ success: true, aceptada: !!aceptada });
            }
        );
    });
});

// 3) Racks que este operador ya rechazó más de 5 veces (el rack sugerido no fue el que eligió).
//    Si la tabla no existe o la BD falla, regresa lista vacía: la sugerencia funciona como antes.
app.get('/api/sugerencias-ia/racks-rechazados', conSesion, (req, res) => {
    const operador = req.sesionNombre.slice(0, 100);
    db.query(
        `SELECT rack_sugerido AS rack, COUNT(*) AS rechazos
           FROM sugerencias_ia_log
          WHERE operador = ? AND aceptada IS NOT NULL AND rack_final IS NOT NULL AND rack_final <> rack_sugerido
          GROUP BY rack_sugerido
         HAVING COUNT(*) > ?`,
        [operador, RECHAZOS_PARA_EXCLUIR_RACK],
        (err, filas) => {
            if (err) {
                console.log("Nota racks-rechazados:", err.message);
                return res.json({ operador, umbral: RECHAZOS_PARA_EXCLUIR_RACK, racks: [] });
            }
            res.json({
                operador,
                umbral: RECHAZOS_PARA_EXCLUIR_RACK,
                racks: (filas || []).map(f => ({ rack: String(f.rack), rechazos: Number(f.rechazos) }))
            });
        }
    );
});

// ======================================================================
// INICIO DE SESIÓN (el PIN se valida solo aquí, nunca en el navegador)
// ======================================================================
// Regla única: el PIN escrito debe ser EXACTAMENTE el guardado en la BD. Sin PIN en la BD no se entra
// (ya no hay respaldo con apellido ni con nombre).
// Freno a intentos repetidos: 5 PIN incorrectos seguidos (mismo nombre + misma IP) bloquean 10 minutos.
const MAX_INTENTOS_PIN = 5;
const BLOQUEO_PIN_MS = 10 * 60 * 1000;
const intentosPin = new Map(); // "NOMBRE|IP" -> { fallos, hasta }
const claveIntento = (req, nombre) => `${nombre}|${ipDeSolicitud(req) || ''}`;
app.post('/api/sesion', (req, res) => {
    if (!db || !estaConectado) return res.status(503).json({ error: 'Sin conexión con la base de datos. Intenta de nuevo en un momento.' });
    const nombre = normalizarNombre(req.body && req.body.nombre);
    const pin = String((req.body && req.body.pin) || '').trim().toUpperCase();
    if (!nombre || !pin) return res.status(400).json({ error: 'Escribe tu nombre y tu PIN.' });

    const clave = claveIntento(req, nombre);
    const intento = intentosPin.get(clave);
    if (intento && intento.hasta > Date.now()) {
        const min = Math.ceil((intento.hasta - Date.now()) / 60000);
        return res.status(429).json({ error: `Demasiados intentos con PIN incorrecto. Espera ${min} min e intenta de nuevo.` });
    }

    buscarOperadorPorNombre(nombre, (err, op) => {
        if (err) {
            console.error(' [KPA Sesión]: error al validar:', err.message);
            return res.status(500).json({ error: 'No se pudo validar tu acceso. Intenta de nuevo.' });
        }
        if (!op) return res.status(401).json({ error: 'Usuario o PIN incorrecto.' });
        const pinBD = String(op.pin || op.password || '').trim().toUpperCase();
        const rol = String(op.rol || op.tipo || '').toUpperCase().trim();
        if (!pinBD) {
            registrarAcceso(req, { nombre, rol, tipo: 'SIN PIN ASIGNADO' });
            return res.status(401).json({ error: 'Tu usuario no tiene PIN asignado. Pide al Admin 1 que te asigne uno.' });
        }
        const ok = pin === pinBD;
        if (!ok) {
            registrarAcceso(req, { nombre, rol, tipo: 'PIN INCORRECTO' });
            const previo = intentosPin.get(clave);
            const bloqueoVencido = previo && previo.hasta && previo.hasta <= Date.now();
            const fallos = (previo && !bloqueoVencido ? previo.fallos : 0) + 1;
            intentosPin.set(clave, { fallos, hasta: fallos >= MAX_INTENTOS_PIN ? Date.now() + BLOQUEO_PIN_MS : 0 });
            if (intentosPin.size > 1000) intentosPin.delete(intentosPin.keys().next().value);
            return res.status(401).json({ error: 'Usuario o PIN incorrecto.' });
        }
        intentosPin.delete(clave);
        if (!ROLES_TODOS.includes(rol)) return res.status(403).json({ error: 'Tu usuario no tiene un rol válido. Pide al administrador que lo revise.' });
        const token = firmarToken({ nombre, rol, exp: Date.now() + DURACION_TOKEN_MS });
        res.json({ token, rol, nombre, super_admin: esSuperAdmin(nombre) });
        registrarAcceso(req, { nombre, rol, tipo: 'INICIO DE SESION' });
    });
});

// ======================================================================
// ADMIN 1 (ADMINISTRADOR PRINCIPAL) + AUDITORÍA DE ACCESO (logs_acceso)
// ======================================================================
// El Admin 1 es el administrador principal (Alexis). En la BD su rol es ADMIN como los demás:
// se identifica por nombre (mismo criterio que el frontend) y además debe tener rol ADMIN vigente.
// Se puede cambiar con la variable de entorno SUPER_ADMIN_NOMBRE.
db.query(`
    CREATE TABLE IF NOT EXISTS logs_acceso (
        id           INT AUTO_INCREMENT PRIMARY KEY,
        nombre       VARCHAR(120) NOT NULL,
        rol          VARCHAR(30)  NULL,
        tipo         VARCHAR(30)  NOT NULL,
        dispositivo  VARCHAR(60)  NULL,
        navegador    VARCHAR(60)  NULL,
        modo         VARCHAR(30)  NULL,
        ip           VARCHAR(64)  NULL,
        user_agent   VARCHAR(512) NULL,
        fecha        DATETIME     NOT NULL,
        INDEX idx_logs_acceso_fecha (fecha),
        INDEX idx_logs_acceso_nombre (nombre)
    )
`, (err) => {
    if (err) return console.error(' [KPA Auditoría]: No se pudo crear logs_acceso:', err.message);
    // Ubicación aproximada por IP (ciudad, estado y proveedor de internet)
    [['ciudad', 'VARCHAR(80)'], ['region', 'VARCHAR(80)'], ['isp', 'VARCHAR(120)']].forEach(([col, tipo]) => {
        db.query(`ALTER TABLE logs_acceso ADD COLUMN ${col} ${tipo} NULL`, (errAlt) => {
            if (errAlt && errAlt.code !== 'ER_DUP_FIELDNAME') console.error(` [KPA Auditoría]: No se pudo agregar ${col}:`, errAlt.message);
        });
    });
});

// Lee el user-agent y lo traduce a algo legible (celular, PC, Android, iOS y navegador)
function describirUserAgent(ua) {
    const t = String(ua || '');
    let dispositivo = 'Desconocido';
    if (/iPhone|iPod/i.test(t)) dispositivo = 'iPhone (iOS)';
    else if (/iPad/i.test(t)) dispositivo = 'iPad (iOS)';
    else if (/Android/i.test(t)) dispositivo = /Mobile/i.test(t) ? 'Celular Android' : 'Tablet Android';
    else if (/CrOS/i.test(t)) dispositivo = 'Chromebook';
    else if (/Windows/i.test(t)) dispositivo = 'PC Windows';
    else if (/Macintosh|Mac OS X/i.test(t)) dispositivo = 'Mac';
    else if (/Linux/i.test(t)) dispositivo = 'PC Linux';

    let navegador = 'Otro';
    if (/Edg(e|A|iOS)?\//i.test(t)) navegador = 'Edge';
    else if (/OPR\/|Opera/i.test(t)) navegador = 'Opera';
    else if (/SamsungBrowser/i.test(t)) navegador = 'Samsung Internet';
    else if (/CriOS|Chrome\//i.test(t)) navegador = 'Chrome';
    else if (/FxiOS|Firefox\//i.test(t)) navegador = 'Firefox';
    else if (/Safari\//i.test(t)) navegador = 'Safari';
    return { dispositivo, navegador };
}

// IP real del cliente: Render pasa la original en X-Forwarded-For (la primera de la lista)
function ipDeSolicitud(req) {
    const reenviada = String(req.get('X-Forwarded-For') || '').split(',')[0].trim();
    const ip = reenviada || (req.socket && req.socket.remoteAddress) || '';
    return ip.replace(/^::ffff:/, '').slice(0, 64) || null;
}

// Guarda un registro de acceso. Nunca bloquea ni rompe el login: si falla, solo se anota en el log.
function registrarAcceso(req, { nombre, rol, tipo }) {
    if (!db || !estaConectado || !nombre) return;
    const ua = String(req.get('User-Agent') || '').slice(0, 512);
    const { dispositivo, navegador } = describirUserAgent(ua);
    const modo = req.body && req.body.app_instalada === true ? 'App instalada' : 'Navegador';
    const ip = ipDeSolicitud(req);
    db.query(
        "INSERT INTO logs_acceso (nombre, rol, tipo, dispositivo, navegador, modo, ip, user_agent, fecha) VALUES (?, ?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP())",
        [String(nombre).slice(0, 120), rol ? String(rol).slice(0, 30) : null, tipo, dispositivo, navegador, modo, ip, ua || null],
        (err, r) => {
            if (err) return console.error(' [KPA Auditoría]: No se pudo registrar el acceso:', err.message);
            // La ubicación se busca después de guardar: el login nunca espera a la API externa
            if (r && r.insertId) completarUbicacionAcceso(r.insertId, ip);
        }
    );
}

// ---------- Geolocalización aproximada por IP (ip-api.com) ----------
// Se consulta en segundo plano y se guarda en el registro unos segundos después.
// IPs privadas o de la red local no se consultan. Si la API falla o tarda, queda 'Desconocido'.
const UBICACION_DESCONOCIDA = { ciudad: 'Desconocido', region: 'Desconocido', isp: 'Desconocido' };
const cacheUbicacion = new Map(); // ip -> { datos, vence }
const DURACION_CACHE_UBICACION_MS = 12 * 60 * 60 * 1000;

function esIpPrivada(ip) {
    const t = String(ip || '').trim().toLowerCase();
    if (!t || t === '::1' || t === 'localhost') return true;
    if (t.includes(':')) return /^(fc|fd|fe80)/.test(t); // IPv6 local
    const p = t.split('.').map(Number);
    if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    return p[0] === 10 || p[0] === 127 || p[0] === 0
        || (p[0] === 172 && p[1] >= 16 && p[1] <= 31)
        || (p[0] === 192 && p[1] === 168)
        || (p[0] === 169 && p[1] === 254)
        || (p[0] === 100 && p[1] >= 64 && p[1] <= 127); // red compartida del operador (CGNAT)
}

async function buscarUbicacionIp(ip) {
    if (esIpPrivada(ip)) return UBICACION_DESCONOCIDA;
    const guardada = cacheUbicacion.get(ip);
    if (guardada && guardada.vence > Date.now()) return guardada.datos;
    try {
        const res = await fetch(`http://ip-api.com/json/${encodeURIComponent(ip)}?fields=status,city,regionName,isp&lang=es`,
            { signal: AbortSignal.timeout(5000) });
        if (!res.ok) return UBICACION_DESCONOCIDA; // 429 = límite de 45 consultas por minuto
        const d = await res.json();
        if (!d || d.status !== 'success') return UBICACION_DESCONOCIDA;
        const datos = {
            ciudad: String(d.city || 'Desconocido').slice(0, 80),
            region: String(d.regionName || 'Desconocido').slice(0, 80),
            isp: String(d.isp || 'Desconocido').slice(0, 120)
        };
        cacheUbicacion.set(ip, { datos, vence: Date.now() + DURACION_CACHE_UBICACION_MS });
        if (cacheUbicacion.size > 500) cacheUbicacion.delete(cacheUbicacion.keys().next().value);
        return datos;
    } catch {
        return UBICACION_DESCONOCIDA;
    }
}

function completarUbicacionAcceso(idRegistro, ip) {
    buscarUbicacionIp(ip).then((u) => {
        if (!db || !estaConectado) return;
        db.query("UPDATE logs_acceso SET ciudad = ?, region = ?, isp = ? WHERE id = ?", [u.ciudad, u.region, u.isp, idRegistro], (err) => {
            if (err) console.error(' [KPA Auditoría]: No se pudo guardar la ubicación:', err.message);
        });
    }).catch(() => {});
}

// Sesión recordada en el celular: se registra al abrir la app con un token válido.
// Para no llenar la tabla, solo una vez cada 30 min por usuario y dispositivo.
// Confirma que la persona siga existiendo con el mismo rol y renueva el token (30 días más),
// así quien usa la app a diario no se queda sin sesión a media jornada.
app.post('/api/sesion/reanudar', conSesion, (req, res) => {
    const datos = { nombre: req.sesionNombre, rol: req.sesionRol };
    const token = firmarToken({ ...datos, exp: Date.now() + DURACION_TOKEN_MS });
    res.json({ ok: true, token, rol: datos.rol, super_admin: esSuperAdmin(datos.nombre) });
    const ua = String(req.get('User-Agent') || '').slice(0, 512);
    db.query(
        "SELECT id FROM logs_acceso WHERE nombre = ? AND tipo = 'SESION RECORDADA' AND user_agent <=> ? AND fecha >= (UTC_TIMESTAMP() - INTERVAL 30 MINUTE) LIMIT 1",
        [datos.nombre, ua || null],
        (err, filas) => {
            if (err || (filas && filas.length)) return;
            registrarAcceso(req, { nombre: datos.nombre, rol: datos.rol, tipo: 'SESION RECORDADA' });
        }
    );
});

// Tabla de auditoría. Solo el Admin 1.
app.get('/api/auditoria/accesos', soloSuperAdmin, (req, res) => {
    const limite = Math.min(Math.max(parseInt(req.query.limite, 10) || 200, 1), 1000);
    db.query(
        "SELECT id, nombre, rol, tipo, dispositivo, navegador, modo, ip, ciudad, region, isp, user_agent, DATE_FORMAT(fecha, '%Y-%m-%dT%H:%i:%sZ') AS fecha FROM logs_acceso ORDER BY fecha DESC, id DESC LIMIT ?",
        [limite],
        (err, filas) => {
            if (err) return res.status(500).json({ error: 'No se pudo consultar la auditoría de acceso.' });
            res.json(filas || []);
        }
    );
});

// Edición de nombre, rol y PIN desde Personal & Accesos. Solo el Admin 1.
app.put('/api/personal/:id', soloSuperAdmin, (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'ID no válido' });
    const nombreNuevo = req.body && req.body.nombre != null ? normalizarNombre(req.body.nombre) : null;
    const pinNuevo = req.body && req.body.pin != null ? String(req.body.pin).trim().toUpperCase() : null;
    const rolNuevo = req.body && req.body.rol != null ? String(req.body.rol).trim().toUpperCase() : null;
    if (!nombreNuevo && !pinNuevo && !rolNuevo) return res.status(400).json({ error: 'No hay cambios que guardar' });
    const ROLES_VALIDOS = ['ADMIN', 'LIDER', 'MONTACARGUISTA', 'PRODUCCION'];
    if (rolNuevo !== null && !ROLES_VALIDOS.includes(rolNuevo)) {
        return res.status(400).json({ error: 'Rol no válido. Usa ADMIN, LIDER, MONTACARGUISTA o PRODUCCION' });
    }
    if (nombreNuevo && (nombreNuevo.length < 3 || nombreNuevo.length > 60 || !/^[A-ZÁÉÍÓÚÜÑ ]+$/.test(nombreNuevo))) {
        return res.status(400).json({ error: 'El nombre solo puede llevar letras y espacios (3 a 60 caracteres)' });
    }
    if (pinNuevo !== null && validarPin(pinNuevo)) return res.status(400).json({ error: validarPin(pinNuevo) });

    buscarFilaPorId('operadores', 'id_operador', id, (fila) => {
        if (!fila) return res.status(404).json({ error: 'No se encontró al operador' });
        const colId = fila.id_operador !== undefined ? 'id_operador' : 'id';
        const nombreActual = normalizarNombre(fila.nombre || fila.nombre_operador);
        const colNombre = fila.nombre !== undefined ? 'nombre' : 'nombre_operador';
        const colPin = fila.pin !== undefined ? 'pin' : (fila.password !== undefined ? 'password' : 'pin');
        const colRol = fila.rol !== undefined ? 'rol' : (fila.tipo !== undefined ? 'tipo' : 'rol');
        const rolActual = String(fila.rol || fila.tipo || '').toUpperCase().trim();
        const cambiaRol = rolNuevo && rolNuevo !== rolActual;
        if (cambiaRol && esSuperAdmin(nombreActual)) {
            return res.status(400).json({ error: 'El rol del Admin 1 no se puede cambiar' });
        }

        if (pinNuevo !== null && esSuperAdmin(nombreActual) && PIN_SUPER_ADMIN && pinNuevo !== PIN_SUPER_ADMIN) {
            return res.status(400).json({ error: 'El PIN del Admin 1 está fijo (SUPER_ADMIN_PIN en Render). Para cambiarlo, cambia esa variable.' });
        }

        const cambiaNombre = nombreNuevo && nombreNuevo !== nombreActual;
        if (cambiaNombre && esSuperAdmin(nombreActual)) {
            return res.status(400).json({ error: 'El nombre del Admin 1 no se puede cambiar desde aquí' });
        }
        if (cambiaNombre && esSuperAdmin(nombreNuevo)) {
            return res.status(400).json({ error: 'Ese nombre está reservado para el Admin 1' });
        }

        const guardar = () => {
            const sets = [];
            const valores = [];
            if (cambiaNombre) { sets.push(`${colNombre} = ?`); valores.push(nombreNuevo); }
            if (cambiaRol) { sets.push(`${colRol} = ?`); valores.push(rolNuevo); }
            if (pinNuevo !== null) { sets.push(`${colPin} = ?`); valores.push(pinNuevo); }
            if (!sets.length) return res.json({ success: true, sin_cambios: true });
            valores.push(id);
            db.query(`UPDATE operadores SET ${sets.join(', ')} WHERE ${colId} = ?`, valores, (err) => {
                if (err) return res.status(500).json({ error: 'No se pudo guardar el cambio' });
                invalidarCacheRoles();
                res.json({ success: true, nombre: cambiaNombre ? nombreNuevo : nombreActual, rol: cambiaRol ? rolNuevo : rolActual });
                avisarTelegram(() => textoPersonal('EDICION', {
                    id,
                    nombre: cambiaNombre ? `${nombreActual} (ahora ${nombreNuevo})` : nombreActual,
                    rol: cambiaRol ? `${rolActual} (ahora ${rolNuevo})` : rolActual,
                    pinCambiado: pinNuevo !== null
                }, `${req.sesionNombre} (ADMIN 1)`));
            });
        };

        if (!cambiaNombre) return guardar();
        // El login es por nombre: no puede haber dos operadores con el mismo
        db.query(`SELECT ${colId} AS id FROM operadores WHERE UPPER(TRIM(${colNombre})) = ? AND ${colId} <> ? LIMIT 1`, [nombreNuevo, id], (err, filas) => {
            if (err) return res.status(500).json({ error: 'No se pudo validar el nombre' });
            if (filas && filas.length) return res.status(409).json({ error: 'Ya existe un operador con ese nombre' });
            guardar();
        });
    });
});

db.query(`
    CREATE TABLE IF NOT EXISTS forecast_clientes (
        id             INT AUTO_INCREMENT PRIMARY KEY,
        cliente        VARCHAR(120) NOT NULL,
        proyecto       VARCHAR(120) NOT NULL,
        cantidad       INT          NOT NULL,
        fecha_entrega  DATE         NOT NULL,
        estado         VARCHAR(20)  NOT NULL DEFAULT 'ACTIVO',
        planta         VARCHAR(50)  NOT NULL DEFAULT 'N/A',
        INDEX idx_fc_estado_fecha (estado, fecha_entrega)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
`, (err) => {
    if (err) return console.log("Nota forecast_clientes:", err.message);
    console.log(" [KPA BD]: Tabla 'forecast_clientes' verificada.");
    // Tablas creadas antes de existir el campo Planta: se agrega la columna (opcional, 'N/A' por defecto)
    db.query("ALTER TABLE forecast_clientes ADD COLUMN planta VARCHAR(50) NOT NULL DEFAULT 'N/A'", (errAlt) => {
        if (errAlt && errAlt.code !== 'ER_DUP_FIELDNAME') console.log("Nota columna planta:", errAlt.message);
        else if (!errAlt) console.log(" [KPA BD]: Columna 'planta' agregada a forecast_clientes.");
    });
    // Nota libre del registro (p. ej. "Proyecto no encontrado en el Master" al importar desde Excel)
    db.query("ALTER TABLE forecast_clientes ADD COLUMN nota VARCHAR(255) NULL", (errAlt) => {
        if (errAlt && errAlt.code !== 'ER_DUP_FIELDNAME') console.log("Nota columna nota:", errAlt.message);
        else if (!errAlt) console.log(" [KPA BD]: Columna 'nota' agregada a forecast_clientes.");
    });
});

// Error de BD: el detalle técnico se queda en el log del servidor; al usuario, un mensaje claro
const errorInterno = (res, err, msg = 'Ocurrió un error al consultar la información. Intenta de nuevo en un momento.') => {
    console.error(' [KPA API]:', err && err.message ? err.message : err);
    return res.status(500).json({ error: msg });
};

const NOTA_PROYECTO_NO_ENCONTRADO = 'Proyecto no encontrado en el Master';

// Cuáles de estos proyectos existen en el catálogo (recetas_proyectos del Master Ingeniería)
const proyectosEnCatalogo = (proyectos, cb) => {
    const lista = [...new Set(proyectos.filter(Boolean))];
    if (!lista.length) return cb(null, new Set());
    db.query("SELECT DISTINCT proyecto FROM recetas_proyectos WHERE proyecto IN (?)", [lista], (err, filas) => {
        if (err) return cb(err);
        cb(null, new Set((filas || []).map(f => String(f.proyecto).toUpperCase())));
    });
};

const ESTADOS_FORECAST = ['ACTIVO', 'ENTREGADO', 'CANCELADO'];

// Valida y limpia los campos del forecast. parcial=true (PUT) permite mandar solo algunos.
const limpiarForecast = (body, parcial) => {
    const b = body || {};
    const datos = {};
    const texto = (v) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().toUpperCase().slice(0, 120);
    if (!parcial || b.cliente !== undefined) {
        datos.cliente = texto(b.cliente);
        if (!datos.cliente) return { error: 'El cliente es obligatorio' };
    }
    if (!parcial || b.proyecto !== undefined) {
        datos.proyecto = texto(b.proyecto);
        if (!datos.proyecto) return { error: 'El proyecto es obligatorio' };
    }
    if (!parcial || b.cantidad !== undefined) {
        const n = Number(b.cantidad);
        if (!Number.isInteger(n) || n <= 0) return { error: 'La cantidad debe ser un número entero mayor a 0' };
        datos.cantidad = n;
    }
    if (!parcial || b.fecha_entrega !== undefined) {
        const f = String(b.fecha_entrega || '').slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(f) || isNaN(Date.parse(f))) return { error: 'Fecha de entrega no válida (AAAA-MM-DD)' };
        datos.fecha_entrega = f;
    }
    // Planta / Destino (P1, P2, PISO...). Opcional: vacío = 'N/A'
    if (!parcial || b.planta !== undefined) {
        datos.planta = texto(b.planta).slice(0, 50) || 'N/A';
    }
    if (b.estado !== undefined || !parcial) {
        const e = String(b.estado || 'ACTIVO').toUpperCase().trim();
        if (!ESTADOS_FORECAST.includes(e)) return { error: `Estado no válido. Usa: ${ESTADOS_FORECAST.join(', ')}` };
        datos.estado = e;
    }
    return { datos };
};

app.get('/api/forecast', soloAdmin, (req, res) => {
    const estado = String(req.query.estado || '').toUpperCase().trim();
    const params = [];
    let sql = "SELECT id, cliente, proyecto, cantidad, DATE_FORMAT(fecha_entrega, '%Y-%m-%d') AS fecha_entrega, estado, planta, nota FROM forecast_clientes";
    if (estado) {
        if (!ESTADOS_FORECAST.includes(estado)) return res.status(400).json({ error: 'Estado no válido' });
        sql += " WHERE estado = ?";
        params.push(estado);
    }
    sql += " ORDER BY (estado = 'ACTIVO') DESC, fecha_entrega ASC, id ASC";
    db.query(sql, params, (err, filas) => {
        if (err) return errorInterno(res, err);
        res.json(filas || []);
    });
});

app.post('/api/forecast', soloAdmin, (req, res) => {
    const { datos, error } = limpiarForecast(req.body, false);
    if (error) return res.status(400).json({ error });
    proyectosEnCatalogo([datos.proyecto], (errCat, existentes) => {
        // Si no se pudo consultar el catálogo no se pone nota (mejor sin nota que una nota falsa)
        datos.nota = !errCat && !existentes.has(datos.proyecto) ? NOTA_PROYECTO_NO_ENCONTRADO : null;
        db.query(
            "INSERT INTO forecast_clientes (cliente, proyecto, cantidad, fecha_entrega, estado, planta, nota) VALUES (?, ?, ?, ?, ?, ?, ?)",
            [datos.cliente, datos.proyecto, datos.cantidad, datos.fecha_entrega, datos.estado, datos.planta, datos.nota],
            (err, r) => {
                if (err) return errorInterno(res, err);
                res.status(201).json({ success: true, id: r.insertId, ...datos });
            }
        );
    });
});

app.put('/api/forecast/:id', soloAdmin, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'ID no válido' });
    const { datos, error } = limpiarForecast(req.body, true);
    if (error) return res.status(400).json({ error });
    if (!Object.keys(datos).length) return res.status(400).json({ error: 'No hay cambios para guardar' });
    if (datos.proyecto === undefined) return actualizarForecast(id, datos, res);
    proyectosEnCatalogo([datos.proyecto], (errCat, existentes) => {
        if (!errCat) datos.nota = existentes.has(datos.proyecto) ? null : NOTA_PROYECTO_NO_ENCONTRADO;
        actualizarForecast(id, datos, res);
    });
});

function actualizarForecast(id, datos, res) {
    const campos = Object.keys(datos);
    db.query(
        `UPDATE forecast_clientes SET ${campos.map(c => `${c} = ?`).join(', ')} WHERE id = ?`,
        [...campos.map(c => datos[c]), id],
        (err, r) => {
            if (err) return errorInterno(res, err);
            if (!r || r.affectedRows === 0) return res.status(404).json({ error: 'Forecast no encontrado' });
            res.json({ success: true, id, ...datos });
        }
    );
}

// Importa el Excel de forecast de un cliente (cuerpo binario .xlsx). Solo ADMIN.
// Lectura heurística (lectorForecast.js): busca la columna con códigos EXP aunque los encabezados no estén en la fila 1,
// la columna de cantidades y, si la hay, la fecha de entrega. Cliente, fecha y planta capturados en pantalla
// llegan en encabezados X-Forecast-* y se usan cuando el Excel no los trae.
const { leerForecastExcel, ErrorForecastExcel } = require('./lectorForecast');
const leerEncabezado = (req, nombre) => {
    try { return decodeURIComponent(req.get(nombre) || '').replace(/[\r\n\t]/g, ' ').trim(); } catch (_) { return ''; }
};

// Memoria del formato de cada cliente: qué encabezado trae la cantidad y la fecha en su Excel.
// Se guarda al importar (lo detectado o lo que el administrador corrigió a mano) y se usa la siguiente vez.
db.query(`
    CREATE TABLE IF NOT EXISTS forecast_perfiles_cliente (
        cliente           VARCHAR(120) NOT NULL PRIMARY KEY,
        enc_cantidad      VARCHAR(120) NULL,
        enc_fecha         VARCHAR(120) NULL,
        corregido_manual  TINYINT(1)   NOT NULL DEFAULT 0,
        veces_usado       INT          NOT NULL DEFAULT 0,
        actualizado_en    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
`, (err) => {
    if (err) console.log("Nota forecast_perfiles_cliente:", err.message);
    else console.log(" [KPA BD]: Tabla 'forecast_perfiles_cliente' verificada.");
});

const cargarPerfilCliente = (cliente, cb) => {
    if (!cliente) return cb(null);
    db.query("SELECT enc_cantidad, enc_fecha, corregido_manual, veces_usado FROM forecast_perfiles_cliente WHERE cliente = ?", [cliente], (err, filas) => {
        if (err) { console.log(" [KPA Forecast] perfil:", err.message); return cb(null); }
        cb(filas && filas[0] ? filas[0] : null);
    });
};

// Columnas elegidas a mano en la vista previa: {"cantidad":"F","fecha":"H"} (fecha "" = usar la capturada)
const leerColumnasElegidas = (req) => {
    const crudo = leerEncabezado(req, 'X-Forecast-Columnas');
    if (!crudo) return null;
    try {
        const o = JSON.parse(crudo);
        const out = {};
        if (o && typeof o.cantidad === 'string' && /^[A-Z]{1,3}$/i.test(o.cantidad)) out.cantidad = o.cantidad.toUpperCase();
        if (o && typeof o.fecha === 'string' && (o.fecha === '' || /^[A-Z]{1,3}$/i.test(o.fecha))) out.fecha = o.fecha.toUpperCase();
        return Object.keys(out).length ? out : null;
    } catch (_) { return null; }
};

app.post('/api/forecast/importar', soloAdmin, express.raw({ type: () => true, limit: '15mb' }), (req, res) => {
    if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'Selecciona el archivo Excel (.xlsx) del cliente.' });
    const cliente = leerEncabezado(req, 'X-Forecast-Cliente');
    const fecha = leerEncabezado(req, 'X-Forecast-Fecha').slice(0, 10);
    const planta = leerEncabezado(req, 'X-Forecast-Planta');
    const vistaPrevia = leerEncabezado(req, 'X-Forecast-Vista-Previa') === '1';
    const elegidas = leerColumnasElegidas(req);
    if (fecha && limpiarForecast({ fecha_entrega: fecha }, true).error) return res.status(400).json({ error: 'La fecha de entrega no es válida.' });
    const defaults = { cliente, fecha_entrega: fecha, planta };

    const leer = (opciones) => {
        try {
            return { lectura: leerForecastExcel(req.body, defaults, opciones) };
        } catch (e) {
            if (!(e instanceof ErrorForecastExcel)) console.log(" [KPA Forecast] Error al leer Excel:", e.message);
            return { error: e instanceof ErrorForecastExcel ? e.message : 'No se pudo leer el archivo. Revisa que sea un Excel .xlsx.' };
        }
    };
    const preferidasDe = (perfil) => perfil ? { cantidad: perfil.enc_cantidad, fecha: perfil.enc_fecha } : null;

    // Cliente para la memoria: el capturado o, si el Excel trae uno solo, ese
    const clienteUnico = (lectura) => {
        if (cliente) return limpiarClave(cliente, 120);
        const set = new Set((lectura.registros || []).map(r => r.cliente).filter(Boolean));
        return set.size === 1 ? [...set][0] : '';
    };

    cargarPerfilCliente(cliente ? limpiarClave(cliente, 120) : '', (perfilCapturado) => {
        let r = leer({ columnas: elegidas, preferidas: elegidas ? null : preferidasDe(perfilCapturado) });
        let perfil = perfilCapturado;
        const seguir = () => {
            if (r.error) return res.status(400).json({ error: r.error });
            procesarImportacion(req, res, r.lectura, { vistaPrevia, elegidas, perfil, clienteMemoria: clienteUnico(r.lectura) });
        };
        // Sin cliente capturado: si el Excel trae un solo cliente con formato recordado, se vuelve a leer con su memoria
        if (perfil || elegidas || r.error || cliente) return seguir();
        const c = clienteUnico(r.lectura);
        if (!c) return seguir();
        cargarPerfilCliente(c, (p) => {
            if (p) { const r2 = leer({ preferidas: preferidasDe(p) }); if (!r2.error) { r = r2; perfil = p; } }
            seguir();
        });
    });
});

function procesarImportacion(req, res, lectura, { vistaPrevia, elegidas, perfil, clienteMemoria }) {
    const a = lectura.analisis;
    const columnas = {
        hoja: lectura.hoja,
        fila_encabezados: a.filaEncabezados,
        formato: a.formato,
        proyecto: lectura.nombreCol(a.colProyecto),
        cantidad: a.colCantidad ? lectura.nombreCol(a.colCantidad) : null,
        fecha: a.colFecha ? lectura.nombreCol(a.colFecha) : (a.colsPorFecha ? `${a.colsPorFecha.length} columnas con fecha en el encabezado` : null),
        cliente: a.colCliente ? lectura.nombreCol(a.colCliente) : null,
        planta: lectura.planta,
        letra_cantidad: a.colCantidad || null,
        letra_fecha: a.colFecha || '',
        origen: lectura.origen || { cantidad: 'auto', fecha: 'auto' },
        cliente_memoria: clienteMemoria || null,
        formato_recordado: !!perfil
    };
    const omitidas = lectura.omitidas.slice();

    // Validación final con las mismas reglas que la captura manual
    const validos = [];
    for (const r of lectura.registros) {
        const { datos, error } = limpiarForecast({ ...r, estado: 'ACTIVO' }, false);
        if (error) { omitidas.push({ fila: r.fila, mensaje: `Fila ${r.fila} (${r.proyecto}): ${error}` }); continue; }
        validos.push(datos);
    }
    omitidas.sort((x, y) => x.fila - y.fila);

    if (vistaPrevia) {
        // No guarda nada: muestra qué columnas se usarían y los primeros renglones para revisarlos
        return res.json({
            vista_previa: true,
            columnas,
            candidatos: a.formato === 'simple' ? lectura.candidatos : [],
            muestra: validos.slice(0, 10),
            total_validos: validos.length,
            proyectos: new Set(validos.map(v => v.proyecto)).size,
            omitidas: omitidas.slice(0, 20).map(o => o.mensaje),
            total_omitidas: omitidas.length,
            filas_leidas: lectura.filasLeidas
        });
    }

    if (!validos.length) {
        return res.status(400).json({
            error: 'No se encontró ningún renglón de forecast válido en el Excel. Revisa las filas marcadas o elige las columnas correctas.',
            columnas,
            candidatos: a.formato === 'simple' ? lectura.candidatos : [],
            omitidas: omitidas.slice(0, 20).map(o => o.mensaje),
            total_omitidas: omitidas.length
        });
    }

    // Proyectos escritos sin ceros (EXP276) se buscan también como vienen en el Master (EXP00276)
    const conCeros = (p) => {
        const m = p.match(/^EXP(\d+)(\.\d+)?$/);
        return m ? `EXP${m[1].padStart(5, '0')}${m[2] || ''}` : p;
    };
    proyectosEnCatalogo(validos.flatMap(v => [v.proyecto, conCeros(v.proyecto)]), (errCat, existentes) => {
        if (errCat) { console.log(" [KPA Forecast]", errCat.message); return res.status(500).json({ error: 'No se pudo consultar el catálogo. No se importó nada; intenta de nuevo en unos minutos.' }); }
        validos.forEach(v => {
            if (!existentes.has(v.proyecto) && existentes.has(conCeros(v.proyecto))) v.proyecto = conCeros(v.proyecto);
            v.nota = existentes.has(v.proyecto) ? null : NOTA_PROYECTO_NO_ENCONTRADO;
        });
        guardarForecastImportado(req, res, validos, omitidas, columnas, lectura.filasLeidas, () => {
            // Aprende el formato de este cliente para la próxima vez (solo formato de una columna de cantidad)
            if (!clienteMemoria || a.formato !== 'simple' || !a.colCantidad) return;
            const encCant = lectura.encabezadoDe(a.colCantidad);
            const encFecha = a.colFecha ? lectura.encabezadoDe(a.colFecha) : '';
            if (!encCant) return; // sin encabezado no hay forma de reconocer la columna la próxima vez
            db.query(
                `INSERT INTO forecast_perfiles_cliente (cliente, enc_cantidad, enc_fecha, corregido_manual, veces_usado)
                 VALUES (?, ?, ?, ?, 1)
                 ON DUPLICATE KEY UPDATE enc_cantidad = VALUES(enc_cantidad), enc_fecha = VALUES(enc_fecha),
                     corregido_manual = GREATEST(corregido_manual, VALUES(corregido_manual)), veces_usado = veces_usado + 1`,
                [clienteMemoria, encCant.slice(0, 120), encFecha.slice(0, 120), elegidas ? 1 : 0],
                (err) => { if (err) console.log(" [KPA Forecast] No se guardó el formato del cliente:", err.message); }
            );
        });
    });
}

// "Se importaron 12 proyectos, asignados a 3 plantas diferentes". Cuenta proyectos distintos (no renglones);
// N/A no cuenta como planta y se menciona aparte. plantas: [{ planta, proyectos }] para el detalle.
function resumenImportacion(nuevos) {
    const porPlanta = new Map();
    nuevos.forEach(v => {
        const p = v.planta || 'N/A';
        if (!porPlanta.has(p)) porPlanta.set(p, new Set());
        porPlanta.get(p).add(v.proyecto);
    });
    const plantas = [...porPlanta.entries()]
        .map(([planta, set]) => ({ planta, proyectos: set.size }))
        .sort((x, y) => (x.planta === 'N/A') - (y.planta === 'N/A') || x.planta.localeCompare(y.planta, 'es', { numeric: true }));
    const total = new Set(nuevos.map(v => v.proyecto)).size;
    const conPlanta = plantas.filter(p => p.planta !== 'N/A');
    const sinPlanta = porPlanta.has('N/A') ? porPlanta.get('N/A').size : 0;
    const proy = (n) => `${n} ${n === 1 ? 'proyecto' : 'proyectos'}`;
    if (!total) return { resumen: 'No se importaron proyectos nuevos.', plantas };
    let resumen = `${total === 1 ? 'Se importó' : 'Se importaron'} ${proy(total)}`;
    if (!conPlanta.length) resumen += `. No se detectó planta en el archivo, ${total === 1 ? 'quedó' : 'quedaron'} como N/A.`;
    else {
        resumen += `, ${total === 1 ? 'asignado' : 'asignados'} a ${conPlanta.length} ${conPlanta.length === 1 ? 'planta' : 'plantas diferentes'}`;
        resumen += sinPlanta ? `. ${proy(sinPlanta)} sin planta ${sinPlanta === 1 ? 'quedó' : 'quedaron'} como N/A.` : '.';
    }
    return { resumen, plantas };
}

// Inserta los renglones importados. Los que ya están registrados igual (mismo cliente, proyecto, fecha y cantidad, ACTIVO)
// se omiten para que subir dos veces el mismo archivo no duplique el requerimiento.
function guardarForecastImportado(req, res, validos, omitidas, columnas, filasLeidas, alGuardar) {
    const claves = validos.map(v => [v.cliente, v.proyecto, v.fecha_entrega]);
    db.query(
        "SELECT cliente, proyecto, DATE_FORMAT(fecha_entrega, '%Y-%m-%d') AS fecha_entrega, cantidad, planta FROM forecast_clientes WHERE estado = 'ACTIVO' AND (cliente, proyecto, fecha_entrega) IN (?)",
        [claves],
        (errDup, existentes) => {
            if (errDup) { console.log(" [KPA Forecast]", errDup.message); return res.status(500).json({ error: 'No se pudo guardar el forecast. No se importó nada; intenta de nuevo en unos minutos.' }); }
            // La planta es parte de la llave: el mismo proyecto puede pedirse igual para dos plantas
            const ya = new Set((existentes || []).map(e => `${e.cliente}|${e.proyecto}|${e.fecha_entrega}|${e.cantidad}|${e.planta}`));
            const nuevos = [];
            let duplicados = 0;
            for (const v of validos) {
                const k = `${v.cliente}|${v.proyecto}|${v.fecha_entrega}|${v.cantidad}|${v.planta}`;
                if (ya.has(k)) { duplicados++; continue; }
                ya.add(k); // también evita repetir el mismo renglón dentro del archivo
                nuevos.push(v);
            }
            const responder = () => {
                const noEncontrados = [...new Set(nuevos.filter(v => v.nota).map(v => v.proyecto))];
                const { resumen, plantas } = resumenImportacion(nuevos);
                console.log(` [KPA Forecast]: ${nuevos.length} renglones importados por ${req.adminNombre} (${duplicados} ya existían, ${omitidas.length} omitidos).`);
                res.json({
                    success: true,
                    importados: nuevos.length,
                    proyectos: new Set(nuevos.map(v => v.proyecto)).size,
                    resumen,
                    plantas,
                    duplicados,
                    no_encontrados: noEncontrados,
                    filas_leidas: filasLeidas,
                    columnas,
                    omitidas: omitidas.slice(0, 50).map(o => o.mensaje),
                    total_omitidas: omitidas.length
                });
            };
            if (!nuevos.length) { if (alGuardar) alGuardar(); return responder(); }
            db.query(
                "INSERT INTO forecast_clientes (cliente, proyecto, cantidad, fecha_entrega, estado, planta, nota) VALUES ?",
                [nuevos.map(v => [v.cliente, v.proyecto, v.cantidad, v.fecha_entrega, 'ACTIVO', v.planta, v.nota])],
                (errIns) => {
                    if (errIns) { console.log(" [KPA Forecast]", errIns.message); return res.status(500).json({ error: 'No se pudo guardar el forecast. No se importó nada; intenta de nuevo en unos minutos.' }); }
                    if (alGuardar) alGuardar();
                    responder();
                }
            );
        }
    );
}

// ======================================================================
// RECETAS DE PROYECTOS (MASTER INGENIERÍA) + REQUERIMIENTO DEL FORECAST · SOLO ADMIN
// ======================================================================
// Importa la hoja EMPAQUE del Excel "MASTER INGENIERÍA DE PROYECTOS": por cada REFERENCIA
// guarda qué COMPONENTES lleva una unidad del proyecto y cuántas piezas de cada uno.
const { leerHojaXlsx } = require('./lectorXlsx');

const HOJA_RECETAS = 'EMPAQUE';
// Columna con las piezas de cada componente por unidad (contenedor) del proyecto.
// BOM PZAS (X) = piezas por contenedor. PCS X DES (W) son piezas por lámina/desarrollo.
const COLUMNA_CANTIDAD_RECETA = { encabezado: 'BOM PZAS', letra: 'X' };

db.query(`
    CREATE TABLE IF NOT EXISTS recetas_proyectos (
        id                   INT AUTO_INCREMENT PRIMARY KEY,
        proyecto             VARCHAR(100) NOT NULL,
        componente           VARCHAR(60)  NOT NULL,
        cantidad_por_unidad  INT          NOT NULL,
        nombre_producto      VARCHAR(255) NULL,
        actualizado_en       DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY uq_receta (proyecto, componente)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
`, (err) => {
    if (err) return console.log("Nota recetas_proyectos:", err.message);
    console.log(" [KPA BD]: Tabla 'recetas_proyectos' verificada.");
    // Tablas creadas antes de guardar el nombre del producto: se agrega la columna una sola vez.
    db.query("ALTER TABLE recetas_proyectos ADD COLUMN nombre_producto VARCHAR(255) NULL AFTER cantidad_por_unidad", (errAlt) => {
        if (errAlt && errAlt.code !== 'ER_DUP_FIELDNAME') console.log("Nota recetas_proyectos.nombre_producto:", errAlt.message);
    });
});

// Historial de importaciones del Master Ingeniería (quién subió qué archivo y cuándo)
db.query(`
    CREATE TABLE IF NOT EXISTS historial_importaciones (
        id                    INT AUTO_INCREMENT PRIMARY KEY,
        fecha_hora            DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
        nombre_archivo        VARCHAR(255) NOT NULL,
        usuario_que_importo   VARCHAR(120) NOT NULL,
        cantidad_proyectos    INT          NOT NULL,
        cantidad_componentes  INT          NOT NULL,
        INDEX idx_hi_fecha (fecha_hora)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
`, (err) => {
    if (err) console.log("Nota historial_importaciones:", err.message);
    else console.log(" [KPA BD]: Tabla 'historial_importaciones' verificada.");
});

const limpiarClave = (v, max) => String(v == null ? '' : v).replace(/['"]/g, '').replace(/\s+/g, ' ').trim().toUpperCase().slice(0, max);

// Lee el Excel y agrupa por REFERENCIA. Si un componente se repite en la misma referencia, se suman.
function extraerRecetas(buffer) {
    let filas;
    try {
        filas = leerHojaXlsx(buffer, HOJA_RECETAS);
    } catch (e) {
        const msg = String(e && e.message || '');
        if (msg.startsWith('No se encontró la hoja')) {
            const hojas = msg.split('Hojas del archivo:')[1];
            throw new ErrorImportacion(`El archivo no tiene la hoja ${HOJA_RECETAS}. Revisa que sea el Master Ingeniería de Proyectos.` + (hojas ? ` Hojas encontradas:${hojas}.` : ''));
        }
        throw new ErrorImportacion('No se pudo leer el archivo. Ábrelo en Excel, guárdalo como libro de Excel (.xlsx) e inténtalo de nuevo.');
    }
    if (!filas.length) throw new ErrorImportacion(`La hoja ${HOJA_RECETAS} está vacía.`);
    // Ubica los encabezados por nombre (si alguien mueve columnas sigue funcionando); si no, usa E / T / X
    const filaEnc = filas.find(f => Object.values(f.celdas).some(v => limpiarClave(v, 40) === 'REFERENCIA'));
    const col = { cliente: 'A', nombre: 'B', referencia: 'E', componente: 'T', cantidad: COLUMNA_CANTIDAD_RECETA.letra };
    if (filaEnc) {
        for (const [letra, v] of Object.entries(filaEnc.celdas)) {
            const t = limpiarClave(v, 40);
            if (t === 'REFERENCIA') col.referencia = letra;
            else if (t === 'CLIENTE') col.cliente = letra;
            else if (t === 'NOMBRE DEL PRODUCTO') col.nombre = letra;
            else if (t === 'COMPONENTE') col.componente = letra;
            else if (t === COLUMNA_CANTIDAD_RECETA.encabezado) col.cantidad = letra;
        }
    }
    const desde = filaEnc ? filaEnc.numero : 0;
    const recetas = {};
    const nombres = {};
    const omitidas = [];
    let filasLeidas = 0;
    // En el Master el NOMBRE DEL PRODUCTO y el CLIENTE vienen solo en la primera fila de cada proyecto
    // (celdas combinadas); se arrastran a las filas siguientes igual que hacía generarCatalogo.js.
    let ultimoNombre = '';
    let ultimoCliente = '';
    for (const f of filas) {
        if (f.numero <= desde) continue;
        const proyecto = limpiarClave(f.celdas[col.referencia], 100);
        const componente = limpiarClave(f.celdas[col.componente], 60);
        const nombreFila = String(f.celdas[col.nombre] == null ? '' : f.celdas[col.nombre]).replace(/\s+/g, ' ').trim();
        const clienteFila = String(f.celdas[col.cliente] == null ? '' : f.celdas[col.cliente]).replace(/\s+/g, ' ').trim();
        if (nombreFila) ultimoNombre = nombreFila;
        if (clienteFila) ultimoCliente = clienteFila;
        if (!proyecto && !componente) continue;
        filasLeidas++;
        if (proyecto && !nombres[proyecto] && ultimoNombre) {
            let nombre = ultimoNombre;
            if (ultimoCliente && !nombre.toUpperCase().includes(ultimoCliente.toUpperCase())) nombre += ` (${ultimoCliente})`;
            nombres[proyecto] = nombre.slice(0, 255);
        }
        const valorCantidad = f.celdas[col.cantidad];
        const cantidad = Number(valorCantidad);
        let motivo = null;
        if (!proyecto) motivo = `falta la REFERENCIA (columna ${col.referencia})`;
        else if (!componente) motivo = `falta el COMPONENTE (columna ${col.componente})`;
        else if (valorCantidad == null || valorCantidad === '') motivo = `falta la cantidad en ${COLUMNA_CANTIDAD_RECETA.encabezado} (columna ${col.cantidad})`;
        else if (!Number.isFinite(cantidad)) motivo = `${COLUMNA_CANTIDAD_RECETA.encabezado} (columna ${col.cantidad}) dice "${String(valorCantidad).slice(0, 30)}" y debe ser un número`;
        else if (cantidad <= 0) motivo = `${COLUMNA_CANTIDAD_RECETA.encabezado} (columna ${col.cantidad}) está en 0 o negativo`;
        if (motivo) {
            omitidas.push({ fila: f.numero, proyecto, componente, motivo, mensaje: `Fila ${f.numero}: ${motivo}` });
            continue;
        }
        const r = (recetas[proyecto] = recetas[proyecto] || {});
        r[componente] = (r[componente] || 0) + Math.round(cantidad);
    }
    return { recetas, nombres, omitidas, filasLeidas, columnas: col, encabezadosEncontrados: !!filaEnc };
}

// Error con mensaje para el usuario (sin tecnicismos)
class ErrorImportacion extends Error {}

// Admin sube el .xlsx tal cual (cuerpo binario). Reemplaza todas las recetas en una transacción
// y deja registro en historial_importaciones. Solo ADMIN (token de sesión firmado + rol vigente en BD).
const MSG_ERROR_GUARDAR = 'No se pudo guardar el catálogo en la base de datos. No se hizo ningún cambio; intenta de nuevo en unos minutos.';

app.post('/api/catalogo/importar', soloAdmin, express.raw({ type: () => true, limit: '15mb' }), (req, res) => {
    if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'Selecciona el archivo Excel (.xlsx) del Master Ingeniería.' });
    let nombreArchivo = 'Master Ingeniería.xlsx';
    try {
        const h = req.get('X-Nombre-Archivo');
        if (h) nombreArchivo = decodeURIComponent(h).replace(/[\r\n\t]/g, ' ').trim().slice(0, 255) || nombreArchivo;
    } catch (_) { /* nombre con caracteres inválidos: se usa el genérico */ }

    let resultado;
    try {
        resultado = extraerRecetas(req.body);
    } catch (e) {
        const msg = e instanceof ErrorImportacion ? e.message : 'No se pudo leer el archivo. Revisa que sea el Master Ingeniería en formato .xlsx.';
        if (!(e instanceof ErrorImportacion)) console.log(" [KPA Recetas] Error al leer Excel:", e.message);
        return res.status(400).json({ error: msg });
    }
    const valores = [];
    for (const [proyecto, comps] of Object.entries(resultado.recetas)) {
        const nombre = resultado.nombres[proyecto] || null;
        for (const [componente, cantidad] of Object.entries(comps)) valores.push([proyecto, componente, cantidad, nombre]);
    }
    if (!valores.length) {
        const c = resultado.columnas;
        let error = `No se encontró ninguna receta válida en la hoja ${HOJA_RECETAS}.`;
        if (!resultado.encabezadosEncontrados) error += ` No se encontró la fila de encabezados; revisa que existan las columnas REFERENCIA (${c.referencia}), COMPONENTE (${c.componente}) y ${COLUMNA_CANTIDAD_RECETA.encabezado} (${c.cantidad}).`;
        return res.status(400).json({
            error,
            omitidas: resultado.omitidas.slice(0, 20).map(o => o.mensaje),
            total_omitidas: resultado.omitidas.length
        });
    }
    const totalProyectos = Object.keys(resultado.recetas).length;

    db.getConnection((errCon, con) => {
        if (errCon) { console.log(" [KPA Recetas]", errCon.message); return res.status(500).json({ error: MSG_ERROR_GUARDAR }); }
        const fallar = (err) => con.rollback(() => { con.release(); console.log(" [KPA Recetas]", err.message); res.status(500).json({ error: MSG_ERROR_GUARDAR }); });
        con.beginTransaction((errTx) => {
            if (errTx) { con.release(); console.log(" [KPA Recetas]", errTx.message); return res.status(500).json({ error: MSG_ERROR_GUARDAR }); }
            con.query("DELETE FROM recetas_proyectos", (errDel) => {
                if (errDel) return fallar(errDel);
                con.query("INSERT INTO recetas_proyectos (proyecto, componente, cantidad_por_unidad, nombre_producto) VALUES ?", [valores], (errIns) => {
                    if (errIns) return fallar(errIns);
                    con.query(
                        "INSERT INTO historial_importaciones (nombre_archivo, usuario_que_importo, cantidad_proyectos, cantidad_componentes) VALUES (?, ?, ?, ?)",
                        [nombreArchivo, req.adminNombre, totalProyectos, valores.length],
                        (errHist) => {
                            if (errHist) return fallar(errHist);
                            con.commit((errCom) => {
                                if (errCom) return fallar(errCom);
                                con.release();
                                invalidarCatalogoSugerencias();
                                console.log(` [KPA Recetas]: ${valores.length} componentes de ${totalProyectos} proyectos importados por ${req.adminNombre} (${nombreArchivo}).`);
                                res.json({
                                    success: true,
                                    proyectos: totalProyectos,
                                    componentes: valores.length,
                                    filas_leidas: resultado.filasLeidas,
                                    omitidas: resultado.omitidas.slice(0, 50).map(o => o.mensaje),
                                    total_omitidas: resultado.omitidas.length,
                                    columnas: resultado.columnas
                                });
                            });
                        }
                    );
                });
            });
        });
    });
});

// Últimas importaciones del Master (la primera es la vigente). Solo ADMIN.
app.get('/api/catalogo/historial', soloAdmin, (req, res) => {
    const limite = Math.min(Math.max(parseInt(req.query.limite, 10) || 10, 1), 50);
    db.query(
        "SELECT id, DATE_FORMAT(fecha_hora, '%Y-%m-%d %H:%i') AS fecha_hora, nombre_archivo, usuario_que_importo, cantidad_proyectos, cantidad_componentes FROM historial_importaciones ORDER BY fecha_hora DESC, id DESC LIMIT ?",
        [limite],
        (err, filas) => {
            if (err) return res.status(500).json({ error: 'No se pudo consultar el historial de importaciones.' });
            res.json(filas || []);
        }
    );
});

// Componentes válidos de un proyecto según el Master (para los selectores de Entrada / Salida / Reubicación).
// Lo usan todos los operadores: solo regresa nombres de componentes, sin cantidades ni forecast.
app.get('/api/recetas/componentes', conSesion, (req, res) => {
    const proyecto = limpiarClave(req.query.proyecto, 100);
    if (!proyecto) return res.status(400).json({ error: 'Indica el proyecto' });
    db.query("SELECT componente FROM recetas_proyectos WHERE proyecto = ? ORDER BY id", [proyecto], (err, filas) => {
        if (err) return res.json({ proyecto, tiene_receta: false, componentes: [], sin_conexion: true });
        const componentes = (filas || []).map(f => f.componente);
        res.json({ proyecto, tiene_receta: componentes.length > 0, componentes });
    });
});

app.get('/api/recetas', soloAdmin, (req, res) => {
    const proyecto = limpiarClave(req.query.proyecto, 100);
    const sql = proyecto
        ? "SELECT proyecto, componente, cantidad_por_unidad FROM recetas_proyectos WHERE proyecto = ? ORDER BY id"
        : "SELECT proyecto, COUNT(*) AS componentes, MAX(actualizado_en) AS actualizado_en FROM recetas_proyectos GROUP BY proyecto ORDER BY proyecto";
    db.query(sql, proyecto ? [proyecto] : [], (err, filas) => {
        if (err) return errorInterno(res, err);
        res.json(filas || []);
    });
});

// Semana ISO (la que se usa en planta: "semana 50")
const semanaIso = (fechaIso) => {
    const d = new Date(`${String(fechaIso).slice(0, 10)}T00:00:00Z`);
    if (isNaN(d)) return null;
    const dia = d.getUTCDay() || 7;
    d.setUTCDate(d.getUTCDate() + 4 - dia);
    const inicio = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
    return Math.ceil(((d - inicio) / 86400000 + 1) / 7);
};

// Piezas en inventario WIP (racks, Lote 6 y piso) por "PROYECTO-COMPONENTE", mismo cálculo que /api/materiales
function existenciasWip(cb) {
    cargarComponentesPorMovimiento((compsPorMov) => db.query("SELECT * FROM movimientos ORDER BY fecha_hora ASC, 1 ASC", (err, filas) => {
        if (err) return cb(err);
        const stock = {};
        Object.values(calcularInventario(filas || [], compsPorMov)).forEach(item => {
            if (item.piezas > 0) stock[item.proyecto] = (stock[item.proyecto] || 0) + item.piezas;
        });
        cb(null, stock);
    }));
}

// Desglose de cada forecast y faltantes. El inventario se reparte entre los forecast ACTIVOS
// por fecha de entrega (el más próximo primero), así dos forecast no cuentan las mismas piezas.
function calcularRequerimientos(forecasts, recetasPorProyecto, stock) {
    const restante = { ...stock };
    const alertas = [];
    const detalle = forecasts.map(f => {
        const receta = recetasPorProyecto[f.proyecto] || [];
        const semana = semanaIso(f.fecha_entrega);
        const lineas = receta.map(r => {
            const clave = `${f.proyecto}-${r.componente}`;
            const necesario = f.cantidad * r.cantidad_por_unidad;
            const existencia = stock[clave] || 0;
            const asignado = Math.min(restante[clave] || 0, necesario);
            restante[clave] = (restante[clave] || 0) - asignado;
            const faltante = necesario - asignado;
            if (faltante > 0) alertas.push({ id_forecast: f.id, proyecto: f.proyecto, componente: r.componente, faltante, necesario, semana, fecha_entrega: f.fecha_entrega });
            return { componente: r.componente, por_unidad: r.cantidad_por_unidad, necesario, existencia, asignado, faltante };
        });
        return { ...f, semana, sin_receta: receta.length === 0, lineas };
    });
    return { forecasts: detalle, alertas };
}

function cargarRecetas(proyectos, cb) {
    if (!proyectos.length) return cb(null, {});
    db.query("SELECT proyecto, componente, cantidad_por_unidad FROM recetas_proyectos WHERE proyecto IN (?) ORDER BY id", [proyectos], (err, filas) => {
        if (err) return cb(err);
        const mapa = {};
        (filas || []).forEach(r => (mapa[r.proyecto] = mapa[r.proyecto] || []).push(r));
        cb(null, mapa);
    });
}

// Requerimiento de todos los forecast ACTIVOS (pestaña Planeación y tarjeta del Inventario)
app.get('/api/planeacion/requerimientos', soloAdmin, (req, res) => {
    db.query("SELECT id, cliente, proyecto, cantidad, DATE_FORMAT(fecha_entrega, '%Y-%m-%d') AS fecha_entrega, estado, planta FROM forecast_clientes WHERE estado = 'ACTIVO' ORDER BY fecha_entrega ASC, id ASC", (err, forecasts) => {
        if (err) return errorInterno(res, err);
        cargarRecetas([...new Set((forecasts || []).map(f => f.proyecto))], (errR, recetas) => {
            if (errR) return errorInterno(res, errR);
            existenciasWip((errS, stock) => {
                if (errS) return errorInterno(res, errS);
                res.json(calcularRequerimientos(forecasts || [], recetas, stock));
            });
        });
    });
});

// Vista previa mientras se captura un forecast (no guarda nada)
app.get('/api/planeacion/calcular', soloAdmin, (req, res) => {
    const proyecto = limpiarClave(req.query.proyecto, 120);
    const cantidad = Number(req.query.cantidad);
    if (!proyecto || !Number.isInteger(cantidad) || cantidad <= 0) return res.status(400).json({ error: 'Indica proyecto y cantidad' });
    cargarRecetas([proyecto], (errR, recetas) => {
        if (errR) return errorInterno(res, errR);
        existenciasWip((errS, stock) => {
            if (errS) return errorInterno(res, errS);
            const fecha = String(req.query.fecha_entrega || '').slice(0, 10);
            const { forecasts } = calcularRequerimientos([{ id: null, proyecto, cantidad, fecha_entrega: fecha }], recetas, stock);
            res.json(forecasts[0]);
        });
    });
});

// ======================================================================
// CANTIDAD SUGERIDA QUE APRENDE DEL USO (modeloPlaneacion.js) · SOLO ADMIN
// Junta el forecast (× receta) de todas las semanas y lo que de verdad salió del WIP a PRODUCCIÓN.
// Aprende cuánto se usa realmente por cada pieza pronosticada y sugiere cuánto tener para las siguientes N semanas.
// Se recalcula en cada consulta, así que cada movimiento y cada forecast nuevo ya cuentan.
// ======================================================================
const { calcularSugeridos } = require('./modeloPlaneacion');

app.get('/api/planeacion/sugerido', soloAdmin, (req, res) => {
    const semanas = Math.min(Math.max(parseInt(req.query.semanas, 10) || 3, 2), 4);
    db.query("SELECT id, proyecto, cantidad, DATE_FORMAT(fecha_entrega, '%Y-%m-%d') AS fecha_entrega, estado FROM forecast_clientes WHERE estado <> 'CANCELADO'", (errF, forecasts) => {
        if (errF) return errorInterno(res, errF);
        cargarRecetas([...new Set((forecasts || []).map(f => f.proyecto))], (errR, recetas) => {
            if (errR) return errorInterno(res, errR);
            const requerimientos = [];
            (forecasts || []).forEach(f => (recetas[f.proyecto] || []).forEach(r => requerimientos.push({
                clave: `${f.proyecto}-${r.componente}`, proyecto: f.proyecto, componente: r.componente,
                piezas: f.cantidad * r.cantidad_por_unidad, fecha_entrega: f.fecha_entrega, estado: f.estado
            })));
            // Consumo real: SALIDAS del WIP con destino PRODUCCIÓN (las de embarques o basura no cuentan)
            db.query(
                "SELECT proyecto, piezas, fecha_hora FROM movimientos WHERE tipo_movimiento = 'SALIDA' AND ubicacion_destino LIKE '%PRODUCCI%' AND fecha_hora >= DATE_SUB(NOW(), INTERVAL 400 DAY)",
                (errC, salidas) => {
                    if (errC) return errorInterno(res, errC);
                    existenciasWip((errS, stock) => {
                        if (errS) return errorInterno(res, errS);
                        const consumos = (salidas || []).map(m => ({
                            clave: String(m.proyecto || '').toUpperCase().trim(),
                            piezas: parseInt(m.piezas, 10) || 0,
                            fecha: m.fecha_hora
                        }));
                        const r = calcularSugeridos({ consumos, requerimientos, stock, hoy: new Date(), semanas });
                        r.sin_receta = [...new Set((forecasts || []).filter(f => f.estado === 'ACTIVO' && !(recetas[f.proyecto] || []).length).map(f => f.proyecto))];
                        res.json(r);
                    });
                }
            );
        });
    });
});

// ======================================================================
// BITÁCORA DE TURNO: notas del líder para el siguiente turno
// Visible para ADMIN, LIDER y MONTACARGUISTA (PRODUCCION no). Exige el token de sesión
// y vuelve a leer el rol vigente en la BD, igual que soloAdmin.
// ======================================================================
const TURNOS_BITACORA = ['1°', '2°', '3°'];

db.query(`
    CREATE TABLE IF NOT EXISTS bitacora_turno (
        id          INT AUTO_INCREMENT PRIMARY KEY,
        fecha_hora  DATETIME     NOT NULL,
        turno       VARCHAR(10)  NOT NULL,
        operador    VARCHAR(120) NOT NULL,
        rol         VARCHAR(30)  NULL,
        nota        TEXT         NOT NULL,
        estado      VARCHAR(10)  NOT NULL DEFAULT 'NO LEIDO',
        leido_por   VARCHAR(120) NULL,
        leido_en    DATETIME     NULL,
        INDEX idx_bitacora_fecha (fecha_hora),
        INDEX idx_bitacora_estado (estado)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
`, (err) => {
    if (err) return console.log("Nota bitacora_turno:", err.message);
    console.log(" [KPA BD]: Tabla 'bitacora_turno' verificada.");
});

const COLUMNAS_BITACORA = `id, turno, operador, rol, nota, estado, leido_por,
    DATE_FORMAT(fecha_hora, '%Y-%m-%dT%H:%i:%sZ') AS fecha_hora,
    DATE_FORMAT(leido_en, '%Y-%m-%dT%H:%i:%sZ') AS leido_en`;

app.get('/api/bitacora', soloBitacora, (req, res) => {
    const limite = Math.min(Math.max(parseInt(req.query.limite, 10) || 100, 1), 500);
    db.query(`SELECT ${COLUMNAS_BITACORA} FROM bitacora_turno ORDER BY fecha_hora DESC, id DESC LIMIT ?`, [limite], (err, filas) => {
        if (err) return res.status(500).json({ error: 'No se pudo consultar la bitácora.' });
        res.json(filas || []);
    });
});

app.post('/api/bitacora', soloBitacora, (req, res) => {
    const nota = String((req.body && req.body.nota) || '').replace(/\r\n/g, '\n').trim();
    const turno = String((req.body && req.body.turno) || '').trim();
    if (!nota) return res.status(400).json({ error: 'Escribe la nota antes de publicar.' });
    if (nota.length > 2000) return res.status(400).json({ error: 'La nota no puede pasar de 2000 caracteres.' });
    if (!TURNOS_BITACORA.includes(turno)) return res.status(400).json({ error: 'Turno no válido.' });
    db.query(
        "INSERT INTO bitacora_turno (fecha_hora, turno, operador, rol, nota, estado) VALUES (UTC_TIMESTAMP(), ?, ?, ?, ?, 'NO LEIDO')",
        [turno, req.sesionNombre, req.sesionRol, nota],
        (err, r) => {
            if (err) return res.status(500).json({ error: 'No se pudo publicar la nota.' });
            db.query(`SELECT ${COLUMNAS_BITACORA} FROM bitacora_turno WHERE id = ?`, [r.insertId], (err2, filas) => {
                if (err2 || !filas || !filas[0]) return res.json({ ok: true, id: r.insertId });
                res.json(filas[0]);
            });
        }
    );
});

// Marcar como leída: cualquiera con acceso, menos el autor (la nota es para el siguiente turno)
app.put('/api/bitacora/:id/leido', soloBitacora, (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Nota no válida.' });
    db.query("SELECT operador, estado FROM bitacora_turno WHERE id = ?", [id], (err, filas) => {
        if (err) return res.status(500).json({ error: 'No se pudo consultar la nota.' });
        const fila = filas && filas[0];
        if (!fila) return res.status(404).json({ error: 'La nota ya no existe.' });
        if (normalizarNombre(fila.operador) === normalizarNombre(req.sesionNombre)) {
            return res.status(400).json({ error: 'La nota la debe marcar como leída alguien del siguiente turno.' });
        }
        if (fila.estado === 'LEIDO') return res.status(409).json({ error: 'La nota ya estaba marcada como leída.' });
        db.query(
            "UPDATE bitacora_turno SET estado = 'LEIDO', leido_por = ?, leido_en = UTC_TIMESTAMP() WHERE id = ? AND estado <> 'LEIDO'",
            [req.sesionNombre, id],
            (errU) => {
                if (errU) return res.status(500).json({ error: 'No se pudo marcar la nota.' });
                db.query(`SELECT ${COLUMNAS_BITACORA} FROM bitacora_turno WHERE id = ?`, [id], (err2, filas2) => {
                    if (err2 || !filas2 || !filas2[0]) return res.json({ ok: true });
                    res.json(filas2[0]);
                });
            }
        );
    });
});

// ======================================================================
// RESET DE DATOS DE PRUEBA (solo Admin 1) · Lanzamiento en planta
// ======================================================================
// Borra los movimientos, el detalle de tarimas, la bitácora de turno y el forecast de prueba,
// y reinicia sus contadores para que el primer movimiento real sea el #1.
// NO toca: operadores, recetas_proyectos (catálogo Master), historial_importaciones ni logs_acceso.
// El log de sugerencias de IA (sugerencias_ia_log) solo se borra si se pide de forma explícita.
//
// Transacción: los DELETE van en una sola transacción (si uno falla, ROLLBACK y no se borra nada).
// No se usa TRUNCATE porque en MySQL hace COMMIT implícito y no se puede deshacer.
// Reiniciar AUTO_INCREMENT requiere ALTER TABLE, que también hace COMMIT implícito, así que se
// ejecuta DESPUÉS del COMMIT, ya con las tablas vacías. Si un ALTER fallara, los datos ya quedaron
// borrados y la respuesta indica qué contador no se reinició (se puede volver a ejecutar sin riesgo).
const TABLAS_RESET = ['tarima_componentes', 'movimientos', 'bitacora_turno', 'forecast_clientes']; // hijos antes que padres
const TABLA_RESET_SUGERENCIAS_IA = 'sugerencias_ia_log';
const FRASE_RESET = 'RESETEAR';

app.post('/api/admin/reset-datos', soloSuperAdmin, (req, res) => {
    const b = req.body || {};
    if (String(b.confirmacion || '').trim().toUpperCase() !== FRASE_RESET) {
        return res.status(400).json({ error: `Para confirmar escribe ${FRASE_RESET}.` });
    }
    const tablas = [...TABLAS_RESET];
    if (b.incluir_sugerencias_ia === true) tablas.push(TABLA_RESET_SUGERENCIAS_IA);
    const MSG_FALLO = 'No se pudo resetear el sistema. No se borró nada; intenta de nuevo.';

    db.getConnection((errCon, con) => {
        if (errCon) return errorInterno(res, errCon, MSG_FALLO);
        const fallar = (err) => con.rollback(() => { con.release(); errorInterno(res, err, MSG_FALLO); });
        con.beginTransaction((errTx) => {
            if (errTx) { con.release(); return errorInterno(res, errTx, MSG_FALLO); }
            const borrados = {};
            const borrar = (i) => {
                if (i >= tablas.length) {
                    return con.commit((errCommit) => {
                        if (errCommit) return fallar(errCommit);
                        con.release();
                        reiniciarContadores(tablas, (contadores) => terminar(borrados, contadores));
                    });
                }
                con.query(`DELETE FROM ${tablas[i]}`, (err, r) => {
                    if (err && err.code !== 'ER_NO_SUCH_TABLE') return fallar(err);
                    borrados[tablas[i]] = r ? r.affectedRows : 0;
                    borrar(i + 1);
                });
            };
            borrar(0);
        });
    });

    function terminar(borrados, contadores) {
        const pendientes = Object.keys(contadores).filter(t => !contadores[t]);
        res.json({
            success: true,
            borrados,
            contadores_reiniciados: pendientes.length === 0,
            ...(pendientes.length ? { aviso: `Los datos se borraron, pero no se pudo reiniciar el contador de: ${pendientes.join(', ')}. Vuelve a ejecutar el reset para intentarlo de nuevo.` } : {})
        });
        console.log(` [KPA Reset]: ${req.sesionNombre} reseteó los datos de prueba: ${JSON.stringify(borrados)}`);
        registrarAcceso(req, { nombre: req.sesionNombre, rol: req.sesionRol, tipo: 'RESET DE DATOS' });
        avisarTelegram(() => [
            '<b>SISTEMA RESETEADO PARA PRODUCCIÓN</b>',
            ...Object.entries(borrados).map(([t, n]) => `• ${escaparHtml(t)}: <b>${escaparHtml(n)}</b> registros borrados`),
            `<b>Por:</b> ${escaparHtml(req.sesionNombre)} (ADMIN 1)`
        ].join('\n'));
    }
});

// Pone AUTO_INCREMENT = 1 en cada tabla (ya vacía). Uno por uno; nunca falla: regresa { tabla: true/false }.
function reiniciarContadores(tablas, cb) {
    const resultado = {};
    const siguiente = (i) => {
        if (i >= tablas.length) return cb(resultado);
        db.query(`ALTER TABLE ${tablas[i]} AUTO_INCREMENT = 1`, (err) => {
            if (err && err.code !== 'ER_NO_SUCH_TABLE') console.error(` [KPA Reset]: no se pudo reiniciar el contador de ${tablas[i]}:`, err.message);
            resultado[tablas[i]] = !err || err.code === 'ER_NO_SUCH_TABLE';
            siguiente(i + 1);
        });
    };
    siguiente(0);
}

// Manejador final de errores de Express: responde 500 en lugar de dejar la petición colgada.
app.use((err, req, res, next) => {
    console.error(' [KPA Servidor]: Error en ' + req.method + ' ' + req.originalUrl + ':', err && err.stack || err);
    if (res.headersSent) return next(err);
    res.status(500).json({ error: 'Error interno del servidor' });
});

const PUERTO = process.env.PORT || 3000;
app.listen(PUERTO, () => {
    console.log(` KPA BACKEND v11.0 CORRIENDO EN PUERTO: ${PUERTO}`);
});