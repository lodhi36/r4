# Base image (Debian slim for prebuilt sharp/native compatibility)
FROM node:20-slim

# Set working directory inside the container
WORKDIR /app

# Copy package.json and package-lock.json
COPY package*.json ./

# Install production dependencies
RUN npm install --omit=dev

# Copy all other project files
COPY . .

# Ensure uploads directory exists
RUN mkdir -p /app/uploads

# Expose port (server.js uses process.env.PORT || 5000)
ENV PORT=5000
EXPOSE 5000

# Command to run the application
CMD ["npm", "start"]
