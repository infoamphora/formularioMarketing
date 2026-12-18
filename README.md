# Formulario Interandina de Comercio

Aplicacion web para registrar datos de usuario y crear un socio de negocios en SAP Business One mediante Service Layer.

## Ejecutar

1. Copia `.env.example` a `.env` y completa las credenciales y parametros reales de SAP. **Nunca subas `.env` a git.**
2. Inicia el servidor.

```bash
node server.js
```

Luego abre `http://localhost:3000`. Tambien puede abrirse `index.html` como archivo local, pero el servidor Node debe estar ejecutandose para enviar los datos a SAP.

## Configuracion SAP incluida

- Las variables de conexion se leen desde `.env` (ver `.env.example`):
  - `PORT`
  - `APP_BASE_PATH`
  - `SAP_B1_SERVICE_LAYER_URL`
  - `SAP_B1_COMPANY_DBAMP`
  - `SAP_B1_COMPANY_DBRTA`
  - `SAP_B1_COMPANY_DBSCA`
  - `SAP_B1_USERNAME`
  - `SAP_B1_PASSWORD`
  - `SAP_B1_BP_SERIES`
  - `SAP_B1_REJECT_UNAUTHORIZED`
  - `SAP_B1_TLS_MIN_VERSION`
  - `SAP_B1_TLS_CIPHERS`
  - `SAP_B1_TIMEOUT_MS`
  - `APP_DEBUG_LOOKUP`
- Campo fecha nacimiento: `U_GSP_BIRTHDATE`
- Campo envio TPV: `U_GSP_SENDTPV='Y'`
- Telefono: se envia a `Cellular` y `Phone1`.
- Al crear un socio nuevo se envia `CardType='cCustomer'`, `GroupCode=185` (Fidelizacion), `CardForeignName` igual al nombre ingresado, `DebitorAccount='1141003'`, `U_GSP_SubGroupCode=2` y `U_GSP_SubGroupName='PERSONA NATURAL'`.
- CardCode: `C+RUT`, por ejemplo `C17273201-1`
- RUT en OCRD: se envia y se busca en Service Layer como `FederalTaxID`, que corresponde a `LicTradNum`.
- El RUT se normaliza sin puntos y con guion antes de crear o actualizar, por ejemplo `17.273.201-1` y `172732011` quedan como `17273201-1`.
- TLS SAP: el backend prueba perfiles TLS con fallback para Service Layer antiguo, incluyendo `TLSv1` y `DEFAULT@SECLEVEL=0`. Se puede cambiar con `SAP_B1_TLS_MIN_VERSION`, `SAP_B1_TLS_CIPHERS` y `SAP_B1_TIMEOUT_MS`.
- Depuracion de busqueda por RUT: `APP_DEBUG_LOOKUP=true` muestra en pantalla la query enviada a Service Layer y el JSON crudo devuelto por SAP.
- Si el formulario se publica bajo una subruta, por ejemplo `/formulario`, define `APP_BASE_PATH=/formulario`. El backend servira HTML, JS, CSS y APIs tanto en local como detras de Apache bajo esa ruta.

Si el socio ya existe en SAP, el formulario muestra un mensaje indicando que existe y actualiza los datos no obligatorios: email, telefono en `Cellular` y `Phone1`, fecha de nacimiento, ciudad, `U_GSP_SENDTPV='Y'` y el RUT normalizado en `LicTradNum`.

La busqueda de socios existentes se realiza con `$filter` sobre `CardCode` y `FederalTaxID`, evitando el `GET BusinessPartners('codigo')` directo porque algunos proxys de Service Layer devuelven `502 Proxy Error` en esa ruta.

Si SAP devuelve un socio sin `CardCode`, el backend repite la busqueda sin `$select`. Si aun asi no recibe el codigo, detiene la actualizacion para evitar llamadas a `BusinessPartners('null')`.

Si el proxy devuelve `502 Proxy Error` durante el `PATCH` de un socio existente, el backend reintenta la actualizacion con `POST` y headers `X-HTTP-Method: PATCH` / `X-HTTP-Method-Override: PATCH`.

Al actualizar un socio existente tambien se asigna siempre `GroupCode=185` (Fidelizacion), aunque estuviera en otro grupo.

## Robot de fidelizacion

`robot.js` corre como proceso aparte. Cada 10 minutos (`ROBOT_INTERVAL_MIN` en `.env`) revisa en las tres CompanyDB las facturas/boletas nuevas (`Invoices`, no canceladas) con la oferta 214. Si el socio de la venta esta en Fidelizacion (185), lo pasa a Clientes Nacionales (100).

- Deteccion de la oferta: si una linea tiene `U_GSP_OFFCODE='214'`, cuenta. Si tiene `*` (varias ofertas combinadas en la linea), el robot toma la Referencia TPV de la factura (`OINV.U_GSP_TPVREF`, formato `VTI - 89A - CAJA 01 - 109788`) y busca en la tabla `@GSP_TPVDISCOUNTS` de esa venta una fila con `U_GSP_OFFCODE='214'`.
- La primera vez solo registra la ultima factura existente; cuenta solo las ventas posteriores a su activacion.
- Revisa las facturas en lotes de 20 y guarda tras cada lote la ultima factura revisada por CompanyDB en `robot-state.json` (ignorado por git). Si SAP falla, solo se reintenta el lote que fallo en el siguiente ciclo. Las marcas que comparten CompanyDB se revisan una sola vez.
- Para volver a revisar ventas pasadas, detener el robot, poner un DocEntry anterior en `robot-state.json` y reiniciarlo; solo cambia socios que sigan en 185.

```bash
node robot.js --once                               # un ciclo y termina
node robot.js --check "VTI - 89A - CAJA 01 - 109788" AMPHORA   # revisa una venta TPV, sin cambiar nada
pm2 start robot.js --name robot-fidelizacion && pm2 save
node robot.test.js                                 # prueba con SAP simulado
```

## Seguridad

Las credenciales SAP no estan en `index.html` ni en `app.js`. El navegador envia los datos al backend local y el backend se comunica con SAP.

`.env` esta en `.gitignore` y nunca debe commitearse. Usa `.env.example` como plantilla.

## Marca Por URL

La marca se puede pasar por URL con `brand` o `marca`, por ejemplo `?brand=AMPHORA`.

- `AMPHORA` muestra `datospersonales@amphora.cl`
- `SCALPERS` muestra `datospersonales@scalpers.cl`
- `RENATTA` usa la identidad visual de Renatta y, mientras no se indique otro correo, conserva `datospersonales@amphora.cl` como respaldo

## CompanyDB por marca

- `AMPHORA` usa `SAP_B1_COMPANY_DBAMP`
- `RENATTA` usa `SAP_B1_COMPANY_DBRTA`
- `SCALPERS` usa `SAP_B1_COMPANY_DBSCA`
