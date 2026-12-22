<?php

namespace App\Http\Controllers;

use App\Models\RdpConnection;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Http\Resources\Json\AnonymousResourceCollection;
use Illuminate\Http\Resources\Json\JsonResource;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Str;

class RdpConnectionController extends Controller
{
    /**
     * Весь справочник RDP-подключений юзера; q ищет по названию, хосту,
     * логину, домену и заметке. Постранично по 20. Пароль НИКОГДА не
     * попадает в ответы (hidden в модели).
     */
    public function index(Request $request): AnonymousResourceCollection
    {
        $validated = $request->validate([
            'q' => ['nullable', 'string', 'max:200'],
        ]);

        $connections = $request->user()->rdpConnections()
            ->when($validated['q'] ?? null, function ($query, $term) {
                $like = '%'.str_replace(['%', '_'], ['\\%', '\\_'], $term).'%';
                $query->where(fn ($q) => $q
                    ->where('name', 'like', $like)
                    ->orWhere('host', 'like', $like)
                    ->orWhere('login', 'like', $like)
                    ->orWhere('domain', 'like', $like)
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
            'domain' => ['nullable', 'string', 'max:200'],
            'password' => ['nullable', 'string', 'max:2000'],
            'note' => ['nullable', 'string', 'max:5000'],
            'session_timeout' => ['nullable', 'integer', 'min:0', 'max:10080'],
        ]);

        $connection = $request->user()->rdpConnections()->create($validated);

        return (new JsonResource($connection))->response()->setStatusCode(201);
    }

    /** Карточка подключения (без секрета — только флаг has_password). */
    public function show(Request $request, RdpConnection $rdpConnection): JsonResource
    {
        abort_unless($rdpConnection->user_id === $request->user()->id, 403);

        return new JsonResource($rdpConnection);
    }

    public function update(Request $request, RdpConnection $rdpConnection): JsonResource
    {
        abort_unless($rdpConnection->user_id === $request->user()->id, 403);

        $validated = $request->validate([
            'name' => ['sometimes', 'string', 'max:200'],
            'host' => ['sometimes', 'string', 'max:300'],
            'port' => ['sometimes', 'integer', 'min:1', 'max:65535'],
            'login' => ['sometimes', 'string', 'max:300'],
            'domain' => ['nullable', 'string', 'max:200'],
            // Пустой пароль при правке = «не менять»; сброс — clear_password
            'password' => ['nullable', 'string', 'max:2000'],
            'clear_password' => ['sometimes', 'boolean'],
            'note' => ['nullable', 'string', 'max:5000'],
            'session_timeout' => ['nullable', 'integer', 'min:0', 'max:10080'],
        ]);

        if (($validated['password'] ?? null) === null) {
            unset($validated['password']);
        }
        if ($validated['clear_password'] ?? false) {
            $validated['password'] = null;
        }
        unset($validated['clear_password']);

        $rdpConnection->update($validated);

        return new JsonResource($rdpConnection);
    }

    public function destroy(Request $request, RdpConnection $rdpConnection): JsonResponse
    {
        abort_unless($rdpConnection->user_id === $request->user()->id, 403);

        $rdpConnection->delete();

        return response()->json(['message' => 'Deleted.']);
    }

    /**
     * Одноразовый тикет сессии (TTL 60 c) — тот же ticket-флоу, что у
     * SSH, но с kind=rdp: redeem в SshConnectionController по kind
     * достаёт RDP-креды (включая domain) для handshake моста с guacd.
     */
    public function session(Request $request, RdpConnection $rdpConnection): JsonResponse
    {
        abort_unless($rdpConnection->user_id === $request->user()->id, 403);

        // Пароль сессии для подключений без сохранённого — как у SSH
        $validated = $request->validate([
            'password' => ['nullable', 'string', 'max:2000'],
        ]);

        $ticket = Str::random(48);
        Cache::put("term-ticket:$ticket", [
            'kind' => 'rdp',
            'connection_id' => $rdpConnection->id,
            'user_id' => $request->user()->id,
            'password_override' => $validated['password'] ?? null,
        ], 60);

        return response()->json(['ticket' => $ticket], 201);
    }
}
