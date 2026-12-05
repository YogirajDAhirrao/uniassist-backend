import "dotenv/config";
import { qdrantClient } from "./src/lib/qdrant.js";
import { initQdrant } from "./src/utils/qdrant-init.js";
await initQdrant();
