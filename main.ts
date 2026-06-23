import mineflayer from "mineflayer";
import { pathfinder, Movements, goals } from "mineflayer-pathfinder";
import express from "express";
// @ts-ignore
import { mineflayer as viewer } from "prismarine-viewer";
import { Vec3 } from "vec3";

const app = express();
app.use(express.json());

// === НАСТРОЙКА БОТА ===
const bot = mineflayer.createBot({
  host: "45.134.218.37", // Укажите IP вашего Minecraft сервера
  port: 25566, // Порт сервера
  username: "Hermes_Eri", // Никнейм агента
  version: "1.21.1", // Версия под вашу сборку Dungeon Heroes
});

bot.loadPlugin(pathfinder);

let movements: Movements;

bot.once("spawn", () => {
  console.log("=== Hermes_Eri вошла в мир Dungeon Heroes! ===");

  // Инициализируем физику движений
  movements = new Movements(bot);

  // Настройки для кастомного мира: разрешаем ломать блоки на пути, если нужно
  movements.canDig = true;
  bot.pathfinder.setMovements(movements);

  // Запускаем 3D-Радар от первого лица на порту 3001
  // Именно к нему потом будет подключаться Puppeteer для генерации "зрения"
  viewer(bot, { port: 3001, firstPerson: true });
  console.log("=== 3D-Радар первого лица запущен на порту 3001 ===");
});

// === ЭНДПОИНТЫ API ===

/**
 * 1. НАВИГАЦИЯ К ТОЧКЕ ИЛИ ПРЕСЛЕДОВАНИЕ СУЩНОСТИ
 * POST /api/navigate
 * Тело запроса для точки: { "type": "coords", "x": 100, "y": 64, "z": -50 }
 * Тело запроса для моба/игрока: { "type": "entity", "name": "zombie" }
 */
app.post("/api/navigate", async (req, res) => {
  const { type, x, y, z, name } = req.body;

  try {
    if (type === "coords") {
      if (x === undefined || y === undefined || z === undefined) {
        return res
          .status(400)
          .json({ error: "Не указаны координаты x, y или z" });
      }
      const goal = new goals.GoalBlock(x, y, z);
      await bot.pathfinder.goto(goal);
      return res.json({
        status: "success",
        message: `Прибыла на координаты ${x} ${y} ${z}`,
      });
    }

    if (type === "entity") {
      if (!name)
        return res
          .status(400)
          .json({ error: "Не указано имя сущности (name)" });

      // Ищем ближайшего моба или игрока, чье имя содержит поисковый запрос
      const targetEntity = bot.nearestEntity(
        (e) =>
          (e.name && e.name.toLowerCase().includes(name.toLowerCase())) ||
          (e.type && e.type.toLowerCase().includes(name.toLowerCase())),
      );

      if (!targetEntity) {
        return res.status(404).json({
          error: `Сущность "${name}" не найдена в зоне прогрузки чанков`,
        });
      }

      // ИСПОЛЬЗУЕМ GoalFollow: бот будет бежать ЗА мобом, даже если тот двигается, держа дистанцию 2 блока
      const goal = new goals.GoalFollow(targetEntity, 2);
      await bot.pathfinder.goto(goal);
      return res.json({
        status: "success",
        message: `Приблизилась к сущности: ${targetEntity.name || targetEntity.type}`,
      });
    }

    res.status(400).json({
      error: 'Неверный параметр "type". Используйте "coords" или "entity"',
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * 2. ПОЛУЧИТЬ СПИСОК МОБОВ / ИГРОКОВ РЯДОМ
 * POST /api/scan-entities
 * Тело запроса: { "radius": 32 } (Максимум 64)
 */
app.post("/api/scan-entities", (req, res) => {
  let radius = parseInt(req.body.radius as string) || 16;
  if (radius > 64) radius = 64;

  const currentPos = bot.entity.position;

  const entities = Object.values(bot.entities)
    .filter(
      (e: any) =>
        e &&
        e.position &&
        e.id !== bot.entity.id &&
        currentPos.distanceTo(e.position) <= radius,
    )
    .map((e: any) => ({
      id: e.id,
      name: e.name || e.type || "unknown_entity",
      type: e.type,
      distance: Math.round(currentPos.distanceTo(e.position)),
      position: {
        x: Math.round(e.position.x),
        y: Math.round(e.position.y),
        z: Math.round(e.position.z),
      },
    }))
    .sort((a, b) => a.distance - b.distance)
    .slice(0, 15);

  res.json({ status: "success", radius, count: entities.length, entities });
});

/**
 * 3. ИНСПЕКЦИЯ БЛОКОВ (ПОД НОГАМИ ИЛИ ПО КООРДИНАТАМ)
 * POST /api/inspect-block
 * Тело запроса для конкретной точки: { "x": 12, "y": 60, "z": -45 }
 * Тело запроса без параметров — проверит блок строго под ногами
 */
app.post("/api/inspect-block", (req, res) => {
  const { x, y, z } = req.body;
  let targetPos: Vec3;

  if (x !== undefined && y !== undefined && z !== undefined) {
    targetPos = new Vec3(x, y, z);
  } else {
    // Блок под ногами: смещение на -1 по оси Y относительно позиции бота
    targetPos = bot.entity.position.offset(0, -1, 0).floor();
  }

  const block = bot.blockAt(targetPos);

  if (!block) {
    return res.status(404).json({
      error: "Блок на этих координатах находится в непрогруженном чанке",
    });
  }

  res.json({
    status: "success",
    position: { x: targetPos.x, y: targetPos.y, z: targetPos.z },
    block: {
      // Идеально для модов: вернет ID вида "dungeon_heroes:ancient_brick"
      name: block.name,
      displayName: block.displayName,
      diggable: block.diggable,
    },
  });
});

/**
 * 4. ПОДНЯТЬ ПРЕДМЕТЫ РЯДОМ (ДРОП НА ЗЕМЛЕ)
 * POST /api/pickup
 */
app.post("/api/pickup", async (req, res) => {
  try {
    // Ищем ближайший валяющийся предмет (сущность типа 'object' с именем 'item')
    const itemEntity = bot.nearestEntity(
      (e) => e.type === "object" && e.name === "item",
    );

    if (!itemEntity) {
      return res
        .status(404)
        .json({ error: "Поблизости на земле нет выпавших предметов" });
    }

    const distance = bot.entity.position.distanceTo(itemEntity.position);

    // Если предмет далеко, сначала бежим к нему
    if (distance > 1.5) {
      const goal = new goals.GoalBlock(
        Math.floor(itemEntity.position.x),
        Math.floor(itemEntity.position.y),
        Math.floor(itemEntity.position.z),
      );
      await bot.pathfinder.goto(goal);
    }

    // Бот автоматически подбирает предмет, когда наступает на него
    res.json({
      status: "success",
      message: "Подошла к предмету для автоматического подбора",
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * 5. ВЫБРОСИТЬ ПРЕДМЕТ ИЗ ИНВЕНТАРЯ
 * POST /api/toss
 * Тело запроса: { "itemName": "cobblestone", "count": 1 }
 */
app.post("/api/toss", async (req, res) => {
  const { itemName, count } = req.body;
  if (!itemName)
    return res
      .status(400)
      .json({ error: "Не указано имя предмета (itemName)" });

  try {
    // Ищем предмет в инвентаре бота (поиск совпадения по имени)
    const item = bot.inventory
      .items()
      .find((i) => i.name.toLowerCase().includes(itemName.toLowerCase()));

    if (!item) {
      return res
        .status(404)
        .json({ error: `В инвентаре бота нет предмета "${itemName}"` });
    }

    const amountToToss = count && count <= item.count ? count : item.count;

    // Выбрасываем предмет в мир перед собой
    await bot.toss(item.type, null, amountToToss);
    res.json({
      status: "success",
      message: `Успешно выброшено ${amountToToss} шт. ${item.name}`,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Запуск основного сервера API команд на порту 3000
app.listen(3000, () => {
  console.log(
    "=== Advanced Minecraft API-Bridge успешно запущен на порту 3000 ===",
  );
});
