<template>
  <section class="collab" aria-label="Совместная сессия">
    <p class="collab__title">Совместная сессия</p>
    <p v-if="joined" class="collab__meta">
      Код {{ sessionId }} · {{ roleLabel }} · участников {{ participantCount }} · версия {{ version }}
    </p>
    <form v-else class="collab__form" @submit.prevent="onJoin">
      <input
        v-model="code"
        class="collab__input"
        maxlength="6"
        autocomplete="off"
        aria-label="Код сессии"
        placeholder="Код"
      />
      <button type="submit" class="collab__btn" :disabled="busy || code.trim().length < 4">Войти</button>
      <button type="button" class="collab__btn" :disabled="busy" @click="onCreate">Создать</button>
    </form>
    <button v-if="joined" type="button" class="collab__btn collab__btn--ghost" @click="onLeave">Выйти</button>
    <p v-if="error" class="collab__error" role="alert">{{ error }}</p>
  </section>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'

const props = defineProps<{
  joined: boolean
  sessionId: string
  role: string
  version: number
  participantCount: number
  error: string
}>()

const emit = defineEmits<{
  create: []
  join: [code: string]
  leave: []
}>()

const code = ref('')
const busy = ref(false)

const roleLabel = computed(() => (props.role === 'host' ? 'ведущий' : 'гость'))

async function onCreate() {
  busy.value = true
  try {
    emit('create')
  } finally {
    busy.value = false
  }
}

async function onJoin() {
  busy.value = true
  try {
    emit('join', code.value)
  } finally {
    busy.value = false
  }
}

function onLeave() {
  code.value = ''
  emit('leave')
}
</script>

<style scoped>
.collab {
  position: fixed;
  left: 0.75rem;
  bottom: 0.75rem;
  z-index: 120;
  width: min(22rem, calc(100vw - 1.5rem));
  padding: 0.75rem 0.85rem;
  border-radius: 0.85rem;
  background: rgba(255, 255, 255, 0.94);
  color: #1a2226;
  box-shadow: 0 8px 24px rgba(44, 53, 57, 0.16);
  font-family:
    'Segoe UI',
    system-ui,
    sans-serif;
}

.collab__title {
  margin: 0 0 0.4rem;
  font-size: 0.82rem;
  font-weight: 700;
}

.collab__meta,
.collab__error {
  margin: 0.35rem 0 0;
  font-size: 0.78rem;
  line-height: 1.35;
}

.collab__error {
  color: #8a2b2b;
}

.collab__form {
  display: flex;
  gap: 0.4rem;
}

.collab__input {
  width: 5.5rem;
  padding: 0.45rem 0.5rem;
  border: 1px solid #c9d0d4;
  border-radius: 0.5rem;
  font-size: 0.9rem;
  text-transform: uppercase;
}

.collab__btn {
  padding: 0.45rem 0.7rem;
  border: none;
  border-radius: 0.5rem;
  background: #0d5c63;
  color: #fff;
  font-size: 0.82rem;
  font-weight: 600;
  cursor: pointer;
}

.collab__btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.collab__btn--ghost {
  margin-top: 0.45rem;
  background: #e7eeef;
  color: #08464c;
}
</style>
