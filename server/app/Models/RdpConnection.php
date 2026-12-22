<?php

namespace App\Models;

use Database\Factories\RdpConnectionFactory;
use Illuminate\Database\Eloquent\Attributes\Fillable;
use Illuminate\Database\Eloquent\Factories\HasFactory;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;

#[Fillable(['user_id', 'name', 'host', 'port', 'login', 'domain', 'password', 'note', 'session_timeout'])]
class RdpConnection extends Model
{
    /** @use HasFactory<RdpConnectionFactory> */
    use HasFactory;

    /** Дефолт порта на уровне модели — дефолт БД не виден в ответе create. */
    protected $attributes = ['port' => 3389];

    protected function casts(): array
    {
        return [
            // Пароль лежит зашифрованным ключом приложения.
            'password' => 'encrypted',
        ];
    }

    /** Наружу пароль не отдаём — только через одноразовый тикет. */
    protected $hidden = ['password'];

    /** Кажущийся флаг — задан ли пароль (сам секрет hidden). */
    protected $appends = ['has_password'];

    public function getHasPasswordAttribute(): bool
    {
        return $this->password !== null && $this->password !== '';
    }

    /** @return BelongsTo<User, $this> */
    public function user(): BelongsTo
    {
        return $this->belongsTo(User::class);
    }
}
