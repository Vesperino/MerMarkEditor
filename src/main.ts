import { createApp } from "vue";
import App from "./App.vue";
import { vTooltip } from "./directives/tooltip";
import "./styles/main.css";
import { installWebImagePolicy } from "./utils/web-images";

installWebImagePolicy();

createApp(App).directive('tooltip', vTooltip).mount("#app");
