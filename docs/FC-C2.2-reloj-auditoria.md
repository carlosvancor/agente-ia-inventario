# FC-C2.2 — El reloj de la auditoría

Una corrida siempre se puede cerrar, por rápida que sea.

---

## 1. Causa raíz

`AuditoriaEjecucion` tomaba sus dos marcas de tiempo de **dos relojes
distintos**:

| Campo | Origen | Reloj |
|---|---|---|
| `fechaInicio` | `@default(now())` de Prisma → `DEFAULT now()` | **PostgreSQL** |
| `fechaFin` | `new Date()` en `finalizarEjecucion` | **Node** |

La columna es `TIMESTAMP(3)`: precisión de milisegundo. Una simulación puede
abrir y cerrar su fila en menos de eso, así que bastaba una fracción de
milisegundo de desfase entre los dos relojes para que el fin quedara **antes**
que el inicio.

Entonces saltaba el CHECK:

```sql
CONSTRAINT "AuditoriaEjecucion_fin_despues_de_inicio"
  CHECK ("fechaFin" IS NULL OR "fechaFin" >= "fechaInicio")
```

### Por qué importaba más de lo que parecía

El `UPDATE` abortaba, así que la fila **se quedaba con `fechaFin` nula**. Y una
fila abierta no es un detalle cosmético: `traslados.service.ts` la documenta
como *«la señal de que algo no termino»*. El defecto fabricaba señales falsas de
corrida interrumpida sobre corridas que habían terminado bien.

Se medía en **tres de cada cinco pasadas** de `auditoria.service.test.ts`.
Durante meses pareció una prueba frágil, no un fallo.

---

## 2. Autoridad temporal, antes y después

| | Antes | Después |
|---|---|---|
| `fechaInicio` | PostgreSQL | PostgreSQL |
| `fechaFin` | **Node** | **PostgreSQL** |
| Inversión posible | sí | **no, por construcción** |

El cierre lee el instante de la base antes de escribirlo:

```sql
SELECT GREATEST(NOW(), "fechaInicio") AS fin
  FROM "AuditoriaEjecucion"
 WHERE "id" = $1 AND "organizationId" = $2
```

### Por qué `GREATEST` y no `NOW()` a secas

Con `NOW()` los dos timestamps ya vendrían del mismo reloj, que resuelve el 99 %
del problema. Pero un ajuste de NTP hacia atrás entre el inicio y el fin
volvería a invertirlos, y el modo de fallo sería idéntico: una fila que no se
puede cerrar.

`GREATEST` lo hace **imposible**, no improbable. El fin nunca puede ser anterior
al inicio pase lo que pase con el reloj del servidor.

### Por qué se LEE el instante en vez de escribirlo en el `UPDATE`

Un `UPDATE ... SET "fechaFin" = NOW()` en crudo saldría de la extensión de
tenancy, y habría que escribirle el filtro de organización a mano. En un camino
de auditoría no conviene tener un punto más que alguien pueda olvidar.

Así, la consulta cruda **solo lee** —y lleva su filtro, vigilado por
`tenancy-raw-sql.test.ts`— mientras la escritura sigue siendo el `update()` de
siempre, con su filtro automático y exactamente los mismos errores que antes.

### Qué NO se tocó

- **El CHECK sigue intacto.** No se relajó ni se eliminó: es la defensa de
  integridad, y ahora además nunca se dispara por este motivo.
- `>=` ya admitía la igualdad, así que **no hizo falta migración**. Con
  precisión de milisegundos, una corrida instantánea puede empezar y acabar en
  la misma marca; exigir `>` obligaría a inventar un milisegundo.
- Actor humano, `correlationId`, estado, contadores y recorte del error: sin
  cambios.
- Si PostgreSQL rechaza un estado inválido, **sigue fallando visiblemente**. No
  se silencia nada.

---

## 3. Duración

`AuditoriaEjecucion` **no tiene columna de duración**, y no se añade. Quien la
necesite la deriva de `fechaFin - fechaInicio`, que ahora son dos marcas del
mismo reloj y por tanto comparables. Unidad: milisegundos; precisión: la de la
columna, `TIMESTAMP(3)`.

`AuditoriaConsulta.duracionMs` (FC-C2) es otra cosa: se mide en Node con
`Date.now()` y es una **métrica no autoritativa**. No se compara con ningún
timestamp de la base, así que no puede producir una inversión.

---

## 4. Evidencia

`tests/auditoria-reloj.test.ts`:

- **Cincuenta aperturas y cierres seguidos** sin trabajo intercalado —el caso
  que rompía— y cero violaciones del CHECK.
- `fechaFin >= fechaInicio` en las cincuenta filas.
- Ninguna corrida cerrada con `fechaFin` nula ni con duración negativa.
- Una corrida **abierta** sí conserva `fechaFin` nula: la señal de interrupción
  sigue funcionando.
- El CHECK sigue rechazando una escritura con fin anterior, hecha por debajo del
  servicio.
- La igualdad se admite.
- No se puede cerrar la corrida de otra organización, y sin contexto de
  organización el cierre falla cerrado.

Y la medida que importa: `auditoria.service.test.ts` pasó de **3 fallos en 5
pasadas** a **5 de 5 en verde**.
