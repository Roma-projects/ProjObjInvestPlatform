# Проверяет и собирает статический клиент перед упаковкой production-образа.
FROM node:22-alpine AS frontend-build
WORKDIR /frontend
COPY frontend/ ./
RUN npm run build

# Упаковывает конфигурацию Nginx и собранный статический клиентский интерфейс.
FROM nginxinc/nginx-unprivileged:1.27-alpine
COPY nginx/default.conf /etc/nginx/conf.d/default.conf
COPY nginx/trusted-proxies.conf /etc/nginx/trusted-proxies.conf
COPY --from=frontend-build /frontend/dist/ /usr/share/nginx/html/
