<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        // Справочник SSH-подключений для браузерного терминала.
        // Пароль в БД — encrypted cast (ключ APP_KEY), наружу через API
        // НЕ отдаётся: выезд только через одноразовый тикет сессии.
        Schema::create('ssh_connections', function (Blueprint $table) {
            $table->id();
            $table->foreignId('user_id')->constrained()->cascadeOnDelete();
            $table->string('name', 200);
            $table->string('host', 300);
            $table->unsignedSmallInteger('port')->default(22);
            $table->string('login', 300);
            $table->text('password')->nullable();
            $table->text('note')->nullable();
            $table->timestamps();
        });
    }

    public function down(): void
    {
        Schema::dropIfExists('ssh_connections');
    }
};
