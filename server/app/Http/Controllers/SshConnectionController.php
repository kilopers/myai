<?php

namespace App\Http\Controllers;

use App\Models\RdpConnection;
use App\Models\SshConnection;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Http\Resources\Json\AnonymousResourceCollection;
use Illuminate\Http\Resources\Json\JsonResource;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Str;

class SshConnectionController extends Controller
{
    /**
     * Весь справочник подключений юзера; q ищет по названию, хосту,
     * логину и заметке. Выдача постраничная по 20 записей.
     * Пароль НИКОГДА не попадает в эти ответы (hidden в модели).
     */
    public function index(Request $request): AnonymousResourceCollection
    {
        $validated = $request->validate([
            'q' => ['nullable', 'string', 'max:200'],
        ]);

        $connections = $request->user()->sshConnections()
            ->when($validated['q'] ?? null, function ($query, $term) {
                $like = '%'.str_replace(['%', '_'], ['\\%', '\\_'], $term).'%';
                $query->where(fn ($q) => $q
                    ->where('name', 'like', $like)
                    ->orWhere('host', 'like', $like)
                    ->orWhere('login', 'like', $like)
                    ->orWhere('note', 'like', $like));
            })
            ->orderBy('name')
            ->paginate(20);

        return JsonResource::collection($connections);
    }

    public function store(Request $request): JsonResponse
    {
        $validated = $request->validate([
            'name' => ['required', 'string', 'max:200'],
            'host' => ['required', 'string', 'max:300'],
            'port' => ['sometimes', 'integer', 'min:1', 'max:65535'],
            'login' => ['required', 'string', 'max:300'],
            'password' => ['nullable', 'string', 'max:2000'],
            'private_key' => ['nullable', 'string', 'max:16000'],
            'key_passphrase' => ['nullable', 'string', 'max:2000'],
            'note' => ['nullable', 'string', 'max:5000'],
            'session_timeout' => ['nullable', 'integer', 'min:0', 'max:10080'],
        ]);

        $connection = $request->user()->sshConnections()->create($validated);

        return (new JsonResource($connection))->response()->setStatusCode(201);
    }

    public function update(Request $request, SshConnection $sshConnection): JsonResource
    {
        abort_unless($sshConnection->user_id === $request->user()->id, 403);

        $validated = $request->validate([
            'name' => ['sometimes', 'string', 'max:200'],
            'host' => ['sometimes', 'string', 'max:300'],
            'port' => ['sometimes', 'integer', 'min:1', 'max:65535'],
            'login' => ['sometimes', 'string', 'max:300'],
            // Пустой секрет при правке = «не менять»; сброс — явный
            // флаг clear_<поле> (фронт шлёт при очистке поля).
            'password' => ['nullable', 'string', 'max:2000'],
            'private_key' => ['nullable', 'string', 'max:16000'],
            'key_passphrase' => ['nullable', 'string', 'max:2000'],
            'clear_password' => ['sometimes', 'boolean'],
            'clear_private_key' => ['sometimes', 'boolean'],
            'note' => ['nullable', 'string', 'max:5000'],
            'session_timeout' => ['nullable', 'integer', 'min:0', 'max:10080'],
        ]);

        foreach (['password', 'private_key', 'key_passphrase'] as $secret) {
            if (($validated[$secret] ?? null) === null) {
                unset($validated[$secret]);
            }
        }
        if ($validated['clear_password'] ?? false) {
            $validated['password'] = null;
        }
        if ($validated['clear_private_key'] ?? false) {
            $validated['private_key'] = null;
            $validated['key_passphrase'] = null;
        }
        unset($validated['clear_password'], $validated['clear_private_key']);

        $sshConnection->update($validated);

        return new JsonResource($sshConnection);
    }

    public function destroy(Request $request, SshConnection $sshConnection): JsonResponse
    {
        abort_unless($sshConnection->user_id === $request->user()->id, 403);

        $sshConnection->delete();

        return response()->json(['message' => 'Deleted.']);
    }

    /** Карточка подключения (без секретов — только флаги has_*). */
    public function show(Request $request, SshConnection $sshConnection): JsonResource
    {
        abort_unless($sshConnection->user_id === $request->user()->id, 403);

        return new JsonResource($sshConnection);
    }

    /**
     * Одноразовый тикет терминальной сессии (TTL 60 c): браузер несёт его
     * в ws-подключение к terminal-сервису, а тот обменивает тикет на креды
     * через внутренний эндпоинт /api/internal/terminal-tickets/{ticket}.
     * Пароль по этой цепочке никогда не доходит до браузера.
     */
    public function session(Request $request, SshConnection $sshConnection): JsonResponse
    {
        abort_unless($sshConnection->user_id === $request->user()->id, 403);

        // Необязательный пароль сессии: у подключения без сохранённых
        // секретов фронт спрашивает пароль в модалке и шлёт его сюда
        // разово — в БД он не пишется, живёт только в тикете 60 с.
        $validated = $request->validate([
            'password' => ['nullable', 'string', 'max:2000'],
        ]);

        $ticket = Str::random(48);
        Cache::put("term-ticket:$ticket", [
            'kind' => 'ssh',
            'connection_id' => $sshConnection->id,
            'user_id' => $request->user()->id,
            'password_override' => $validated['password'] ?? null,
        ], 60);

        return response()->json(['ticket' => $ticket], 201);
    }

    /**
     * Внутренний эндпоинт для terminal-сервиса (docker-сеть): разовый
     * обмен тикета на параметры SSH-подключения. Доступ — только по
     * заголовку X-Terminal-Token (env TERMINAL_INTERNAL_TOKEN).
     * Тикет одноразовый: Cache::pull атомарно достаёт и удаляет.
     */
    public function redeemTicket(Request $request, string $ticket): JsonResponse
    {
        $expected = (string) config('services.terminal.internal_token', '');
        $given = (string) $request->header('X-Terminal-Token', '');
        if ($expected === '' || ! hash_equals($expected, $given)) {
            return response()->json(['message' => 'Unauthorized'], 401);
        }

        $payload = Cache::pull("term-ticket:$ticket");
        if ($payload === null) {
            return response()->json(['message' => 'Ticket expired or already used'], 410);
        }

        // Развилка по типу подключения: у ssh и rdp общий ticket-флоу,
        // разные креды для моста (rdp — domain, без ключей)
        $kind = $payload['kind'] ?? 'ssh';
        if ($kind === 'rdp') {
            $connection = RdpConnection::find($payload['connection_id']);
            if ($connection === null) {
                return response()->json(['message' => 'Connection not found'], 404);
            }

            return response()->json([
                'kind' => 'rdp',
                'connection_id' => $connection->id,
                'session_timeout' => $connection->session_timeout ?? 0,
                'host' => $connection->host,
                'port' => $connection->port,
                'login' => $connection->login,
                'domain' => $connection->domain,
                'password' => $payload['password_override'] ?? $connection->password,
            ]);
        }

        $connection = SshConnection::find($payload['connection_id']);
        if ($connection === null) {
            return response()->json(['message' => 'Connection not found'], 404);
        }

        return response()->json([
            'kind' => 'ssh',
            'connection_id' => $connection->id,
            'session_timeout' => $connection->session_timeout ?? 0,
            'host' => $connection->host,
            'port' => $connection->port,
            'login' => $connection->login,
            'password' => $payload['password_override'] ?? $connection->password,
            'private_key' => $connection->private_key,
            'key_passphrase' => $connection->key_passphrase,
        ]);
    }
}
